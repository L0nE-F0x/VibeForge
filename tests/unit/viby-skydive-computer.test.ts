import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AppUiDriver, HyprlandWaylandDriver, type WebContentsLike } from "../../electron/computer-use.js";
import { closeWaylandPointerPools, WaylandPointerPool } from "../../electron/wayland-pointer.js";
import {
  cropPpmRegion,
  formatFrameChange,
  frameChangeRegion,
  HUMAN_OVERRIDE_MESSAGE,
  HumanOverrideError,
  parseHyprctlCursorPos,
  parseZoomRegion,
  sawOnScreen,
} from "../../src/core/computer-use.js";
import { ppmToPng, readPngDimensions } from "../../src/core/computer-vision.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { inspectOrchestratorStep } from "../../src/core/service/orchestrator-inspect.js";
import { computerGrantsFor, computerStepIssue, describeComputerStep } from "../../src/shared/computer-use.js";
import { resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import { classifyStepRisk } from "../../src/shared/orchestrator-risk.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

function makePpm(width: number, height: number, patch?: { x: number; y: number; w: number; h: number; r: number; g: number; b: number }): Buffer {
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, "ascii");
  const body = Buffer.alloc(width * height * 3, 20);
  if (patch) {
    for (let y = patch.y; y < patch.y + patch.h; y += 1) {
      for (let x = patch.x; x < patch.x + patch.w; x += 1) {
        const off = (y * width + x) * 3;
        body[off] = patch.r;
        body[off + 1] = patch.g;
        body[off + 2] = patch.b;
      }
    }
  }
  return Buffer.concat([header, body]);
}

describe("Skydive geometry, PPM/PNG, spatial diff, and Wayland pointer pool helpers", () => {
  it("computes spatial diff regions, formats them, and matches sawOnScreen with or without suffix", () => {
    const a = makePpm(100, 80);
    const b = makePpm(100, 80, { x: 20, y: 10, w: 30, h: 20, r: 240, g: 240, b: 240 });
    const diff = frameChangeRegion(a, b);
    expect(diff).not.toBeNull();
    expect(diff!.changedPixels).toBeGreaterThan(0);
    expect(diff!.bbox).toBeTruthy();
    const formatted = formatFrameChange(diff!);
    expect(formatted).toMatch(/^Something in it changed on screen\. \(\d+% in \d+,\d+–\d+,\d+\)$/);
    expect(sawOnScreen(`Pressed F8. ${formatted}`)).toBe(formatted);
    expect(sawOnScreen("Pressed F8. Something in it changed on screen.")).toBe("Something in it changed on screen.");
    expect(/^Key .+ in .+(?:\.|\))$/.test(`Key F8 in Mistrunner Jam Edition. ${formatted}`)).toBe(true);
  });

  it("parses cursorpos, zoom regions, crops PPM, and encodes pure-Node PNG", () => {
    expect(parseHyprctlCursorPos('{"x": 420.4, "y": 199.7}')).toEqual({ x: 420, y: 200 });
    expect(parseHyprctlCursorPos("bad")).toBeNull();

    expect(parseZoomRegion("top-left", 1000, 800)).toEqual({ x: 0, y: 0, width: 500, height: 400 });
    expect(parseZoomRegion("bottom-right", 1000, 800)).toEqual({ x: 500, y: 400, width: 500, height: 400 });
    expect(parseZoomRegion("center", 1000, 800)).toEqual({ x: 250, y: 200, width: 500, height: 400 });
    expect(parseZoomRegion("100,50,200,150", 1000, 800)).toEqual({ x: 100, y: 50, width: 200, height: 150 });
    expect(parseZoomRegion("100,50->300,200", 1000, 800)).toEqual({ x: 100, y: 50, width: 200, height: 150 });
    expect(parseZoomRegion("invalid", 1000, 800)).toBeNull();

    const ppm = makePpm(64, 48, { x: 16, y: 12, w: 16, h: 12, r: 255, g: 0, b: 0 });
    const cropped = cropPpmRegion(ppm, { x: 16, y: 12, width: 16, height: 12 });
    expect(cropped).not.toBeNull();
    const png = ppmToPng(cropped!.ppm);
    expect(png).not.toBeNull();
    expect(png!.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(readPngDimensions(png!)).toEqual({ width: 16, height: 12 });
    expect(ppmToPng(Buffer.from("not a ppm"))).toBeNull();
  });

  it("validates, describes, grant-checks, risk-classes, and resolves Skydive actions and reflexes", () => {
    expect(computerStepIssue({ action: "zoom", prompt: "top-right" })).toBeNull();
    expect(computerStepIssue({ action: "zoom", prompt: "10,20,300,200" })).toBeNull();
    expect(computerStepIssue({ action: "zoom", prompt: "not a region" })).toBe("prompt");
    expect(computerStepIssue({ action: "wait-for", prompt: "label:Ready" })).toBeNull();
    expect(computerStepIssue({ action: "wait-for", prompt: "window:Chrome" })).toBeNull();
    expect(computerStepIssue({ action: "wait-for", prompt: "change" })).toBeNull();
    expect(computerStepIssue({ action: "wait-for", prompt: "nonsense" })).toBe("prompt");
    expect(computerStepIssue({ action: "switch-workspace", target: "3" })).toBeNull();
    expect(computerStepIssue({ action: "switch-workspace", target: "3", options: "surface=app" })).toBe("target");

    expect(describeComputerStep({ action: "zoom", prompt: "center" })).toBe("Zoom center");
    expect(describeComputerStep({ action: "switch-workspace", target: "4" })).toBe("Switch to workspace 4");
    expect(describeComputerStep({ action: "wait-for", prompt: "label:Save" })).toBe("Wait for label:Save");

    // scroll with until=label: must require "see" grant in addition to "pointer".
    expect(computerGrantsFor("scroll", "", "desktop", "down 3", 'until=label:"Save"')).toEqual(["pointer", "see"]);
    expect(computerGrantsFor("scroll", "", "desktop", "down 3")).toEqual(["pointer"]);

    const baseStep = { id: "s1", kind: "computer" as const, engineId: "", workspaceId: "", branch: "", target: "", asked: "", state: "planned" as const, error: null, ptyId: null, openedWorkspaceId: null };
    expect(classifyStepRisk({ ...baseStep, action: "zoom", prompt: "center" }, null).risk).toBe("read");
    expect(classifyStepRisk({ ...baseStep, action: "wait-for", prompt: "change" }, null).risk).toBe("read");
    expect(classifyStepRisk({ ...baseStep, action: "switch-workspace", target: "2", prompt: "" }, null).risk).toBe("low");

    const ctx = { workspaces: [], engines: [], running: [] };
    const scrollReflex = resolveLocalReflex("scroll down until Save", ctx);
    expect(scrollReflex?.kind === "steps" ? scrollReflex.rawSteps[0] : null).toMatchObject({
      kind: "computer",
      action: "scroll",
      prompt: "down 3",
      options: 'surface=desktop,until=label:"Save"',
    });
    const switchReflex = resolveLocalReflex("switch to workspace 3", ctx);
    expect(switchReflex?.kind === "steps" ? switchReflex.rawSteps[0] : null).toMatchObject({
      kind: "computer",
      action: "key",
      prompt: "Super+3",
    });
    const moveReflex = resolveLocalReflex("move notes to workspace 3", ctx);
    expect(moveReflex?.kind === "steps" ? moveReflex.rawSteps[0] : null).toMatchObject({
      kind: "computer",
      action: "move-window-workspace",
      target: "notes",
      prompt: "3",
    });
  });

  it("closes WaylandPointerPool cleanly and fails closed when socket is unreachable", async () => {
    const pool = new WaylandPointerPool("/nonexistent-wayland-pool.sock", 50);
    await expect(pool.send(async () => {}, undefined, "click", 1)).resolves.toBe(false);
    pool.close();
    closeWaylandPointerPools();
  });
});

describe("HyprlandWaylandDriver and AppUiDriver Skydive upgrades", () => {
  it("supports zoom, switch-workspace, wait-for, scroll until, wl-copy paste/restore, and human override", async () => {
    const dataRoot = tempDir();
    const bins = new Set(["hyprctl", "grim", "tesseract", "wtype", "wl-copy", "wl-paste", "ydotool"]);
    let cursor = { x: 100, y: 100 };
    let activeWs = "1";
    let clipboard = "previous clip";
    let activeClass = "ghostty";
    let ocrStep = 0;
    const executed: Array<{ bin: string; args: string[]; input?: string }> = [];
    const ppmA = makePpm(200, 120);
    const ppmB = makePpm(200, 120, { x: 20, y: 20, w: 60, h: 40, r: 220, g: 220, b: 220 });
    const frameSeq = [ppmA, ppmA, ppmB];
    let waitMode = false;

    const driver = new HyprlandWaylandDriver({
      dataRoot,
      getAppWebContents: () => null,
      getBrowserWebContents: () => null,
      resolveBin: (b) => (bins.has(b) ? `/usr/bin/${b}` : null),
      uinputWritable: () => false,
      pauseOnMouseMove: () => true,
      actionPace: () => "fastest",
      execFileBufferImpl: async (file, _args) => {
        const bin = path.basename(file);
        if (bin === "grim") {
          if (waitMode) {
            const next = frameSeq.shift() ?? ppmB;
            return { stdout: next, stderr: "" };
          }
          return { stdout: ppmA, stderr: "" };
        }
        if (bin === "tesseract") {
          ocrStep += 1;
          const label = ocrStep >= 2 ? "Ready" : "Loading";
          return { stdout: Buffer.from(`5\t1\t1\t1\t1\t1\t20\t20\t40\t16\t96\t${label}\n`), stderr: "" };
        }
        return { stdout: Buffer.alloc(0), stderr: "" };
      },
      execFileImpl: async (file, args, opts) => {
        const bin = path.basename(file);
        executed.push({ bin, args, input: typeof opts?.input === "string" ? opts.input : undefined });
        if (bin === "hyprctl") {
          if (args[1] === "cursorpos") return { stdout: JSON.stringify(cursor), stderr: "" };
          if (args[1] === "clients") {
            return {
              stdout: JSON.stringify([{ address: "0xaa", stableId: "40", class: activeClass, title: "Notes", workspace: { name: activeWs }, at: [0, 0], size: [800, 600], focusHistoryID: 0 }]),
              stderr: "",
            };
          }
          if (args[1] === "activewindow") {
            return {
              stdout: JSON.stringify({ address: "0xaa", class: activeClass, title: "Notes", workspace: { name: activeWs }, at: [0, 0], size: [800, 600] }),
              stderr: "",
            };
          }
          if (args[1] === "monitors") {
            return {
              stdout: JSON.stringify([{ name: "eDP-1", width: 200, height: 120, x: 0, y: 0, scale: 1, focused: true, activeWorkspace: { name: activeWs } }]),
              stderr: "",
            };
          }
          if (args[0] === "status") return { stdout: "configProvider: lua", stderr: "" };
          if (args[0] === "dispatch") {
            const ws = /workspace = "([^"]+)"/.exec(args[1])?.[1];
            if (ws) activeWs = ws;
            return { stdout: "ok", stderr: "" };
          }
        }
        if (bin === "grim") {
          fs.writeFileSync(args.at(-1)!, ppmA);
          return { stdout: "", stderr: "" };
        }
        if (bin === "tesseract") {
          ocrStep += 1;
          const label = ocrStep >= 2 ? "Ready" : "Loading";
          return { stdout: `5\t1\t1\t1\t1\t1\t20\t20\t40\t16\t96\t${label}\n`, stderr: "" };
        }
        if (bin === "wl-paste") return { stdout: clipboard, stderr: "" };
        if (bin === "wl-copy") {
          clipboard = args.includes("--clear") ? "" : String(opts?.input ?? "");
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    // Zoom with region + cursor metadata.
    const zoomed = await driver.screenshot({ surface: "desktop", region: "top-left" });
    expect(zoomed.details).toContain("Cursor: (100, 100)");
    expect(zoomed.details).toContain("zoom 0,0");

    // Switch workspace.
    const wsRes = await driver.act({ action: "switch-workspace", surface: "desktop", target: "3", prompt: "" });
    expect(wsRes).toBe("Switched to workspace 3.");

    // Paste text uses Ctrl+Shift+v in terminal (ghostty) and restores previous clipboard.
    await driver.act({ action: "type", surface: "desktop", target: "", prompt: "line 1\nline 2", options: "paste=true" });
    expect(clipboard).toBe("previous clip");
    expect(executed.some((e) => e.bin === "wl-copy" && e.input === "line 1\nline 2")).toBe(true);

    // Non-terminal uses Ctrl+v.
    activeClass = "firefox";
    await driver.act({ action: "type", surface: "desktop", target: "", prompt: "hello world", options: "paste=true" });
    expect(clipboard).toBe("previous clip");

    // wait-for window / label / change.
    expect(await driver.act({ action: "wait-for", surface: "desktop", target: "", prompt: "window:Notes" })).toContain("Notes");
    expect(await driver.act({ action: "wait-for", surface: "desktop", target: "", prompt: "label:Ready" })).toContain("Ready");
    waitMode = true;
    expect(await driver.act({ action: "wait-for", surface: "desktop", target: "", prompt: "change" })).toBeTruthy();
    waitMode = false;

    // scroll until=label:.
    ocrStep = 1;
    const scrolled = await driver.act({ action: "scroll", surface: "desktop", target: "", prompt: "down 1", options: "until=label:Ready,maxTicks=3" });
    expect(scrolled).toContain("Ready");

    // Human override (>35px movement after a commanded cursor position).
    await driver.act({ action: "move", surface: "desktop", target: "100,100", prompt: "" });
    cursor = { x: 250, y: 250 };
    await expect(driver.act({ action: "click", surface: "desktop", target: "100,100", prompt: "" })).rejects.toThrow(HumanOverrideError);
  });

  it("supports AppUiDriver zoom, wait-for, and scroll until=label:", async () => {
    let calls = 0;
    const wc: WebContentsLike = {
      isDestroyed: () => false,
      capturePage: async () => ({
        isEmpty: () => false,
        toPNG: () => Buffer.alloc(16),
        getSize: () => ({ width: 400, height: 300 }),
        resize: () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(16), getSize: () => ({ width: 400, height: 300 }) }),
        crop: () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(16), getSize: () => ({ width: 200, height: 150 }) }),
      }),
      executeJavaScript: (async (code: string) => {
        if (code.includes("innerText") || code.includes("getBoundingClientRect")) {
          calls += 1;
          return { vw: 400, vh: 300, w: 400, h: 300, title: "App", items: [{ label: calls >= 2 ? "DoneBtn" : "StartBtn", x: 10, y: 10, w: 50, h: 20, tag: "button" }], anchors: [] };
        }
        if (code.includes("scrollBy")) return { ok: true };
        return { x: 10, y: 10, w: 50, h: 20, label: "DoneBtn" };
      }) as WebContentsLike["executeJavaScript"],
      sendInputEvent: () => {},
    };
    const appUi = new AppUiDriver({
      dataRoot: tempDir(),
      getAppWebContents: () => wc,
      getBrowserWebContents: () => null,
      allowOwnControls: () => true,
      actionPace: () => "fastest",
    });

    const zoomShot = await appUi.screenshot("app", { region: "top-left" });
    expect(zoomShot.width).toBe(200);
    expect(await appUi.act({ surface: "app", action: "wait-for", target: "", prompt: "label:DoneBtn" })).toContain("DoneBtn");
    calls = 0;
    expect(await appUi.act({ surface: "app", action: "scroll", target: "", prompt: "down 2", options: "until=label:DoneBtn,maxTicks=3" })).toContain("DoneBtn");
  });
});

describe("OrchestratorService Skydive integration", () => {
  it("supports zoom inspect, browser/app look-ahead, jpg mediaType, immediate HumanOverrideError stop, and one-shot recovery", async () => {
    const ctx = setup();
    const enginesFile = path.join(ctx.configRoot, "engines.json");
    const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
    engines.engines.push({ id: "claude", label: "Claude Code", bin: "argy", args: [] });
    fs.writeFileSync(enginesFile, JSON.stringify(engines));

    const jpgPath = path.join(tempDir(), "shot.jpg");
    fs.writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    let actCalls = 0;
    let overrideNext = false;
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async (opts) => ({
        path: jpgPath,
        surface: opts?.surface ?? "desktop",
        mediaType: "image/jpeg",
        summary: `Captured ${opts?.surface ?? "desktop"}${opts?.region ? ` zoom ${opts.region}` : ""}`,
        details: `Surface: ${opts?.surface ?? "desktop"}${opts?.region ? ` region=${opts.region}` : ""}`,
      }),
      act: async (opts) => {
        actCalls += 1;
        if (overrideNext) throw new HumanOverrideError();
        if (actCalls === 1) throw new Error("No open window matched that name.");
        return `Done ${opts.action}.`;
      },
    };
    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "claude", mode: "go" },
      computerUse: { on: true, app: { see: true, pointer: true, keys: true }, browser: { see: true, pointer: true, keys: true }, desktop: { see: true, pointer: true, keys: true } },
    });

    // Direct zoom inspect handler.
    const inspected = await inspectOrchestratorStep(
      {
        computer: ctx.host.computer,
        core: { store: { readSettings: () => ctx.svc.getSettings() }, options: { host: ctx.host } } as never,
        workspaces: {} as never,
        messages: {} as never,
        copies: { list: () => [] } as never,
        models: new Map(),
        planner: () => "claude",
        listModels: async () => [],
        buildSettingsContext: () => ({} as never),
        projectsFolder: () => "~/Projects",
      },
      { id: "i1", kind: "inspect", action: "zoom", target: "desktop", prompt: "bottom-right", options: "surface=desktop", engineId: "", workspaceId: "", branch: "", asked: "", state: "planned", error: null, ptyId: null, openedWorkspaceId: null },
    );
    expect(inspected.summary).toContain("zoom bottom-right");
    expect(inspected.imagePath).toBe(jpgPath);

    // One-shot recovery re-enters the outer round loop instead of falling through to stale observeSteps.
    const answers = [
      { say: "", steps: [{ kind: "computer", action: "click", target: "10,10", options: "surface=browser" }, { kind: "inspect", action: "browser-ui" }] },
      { say: "", steps: [{ kind: "computer", action: "click", target: "20,20", options: "surface=browser" }, { kind: "inspect", action: "browser-ui" }] },
      { say: "Recovered and checked the browser.", steps: [] },
    ];
    const seenPrompts: string[] = [];
    ctx.svc.orchestrator.runner = async (argv, _cwd, _sig, _to, stdin): Promise<BrainRun> => {
      seenPrompts.push(argv.join(" ") + (stdin ?? ""));
      return { code: 0, stdout: JSON.stringify(answers.shift() ?? { say: "Done.", steps: [] }), stderr: "", timedOut: false };
    };
    await ctx.svc.orchestratorAsk("check the current tab in the browser");
    await until(() => ctx.svc.orchestratorView().turns.at(-1)?.plan === "done");
    expect(seenPrompts[0]).toContain("Browser Dock");
    expect(seenPrompts[1]).toContain("[Recovery after failed step]");
    expect(actCalls).toBe(2);

    // HumanOverrideError stops immediately without triggering recovery.
    overrideNext = true;
    const beforeRecoveryPrompts = seenPrompts.length;
    ctx.svc.orchestrator.runner = async (argv, _cwd, _sig, _to, stdin): Promise<BrainRun> => {
      seenPrompts.push(argv.join(" ") + (stdin ?? ""));
      if (seenPrompts.length === beforeRecoveryPrompts + 1) {
        return { code: 0, stdout: JSON.stringify({ say: "", steps: [{ kind: "computer", action: "click", target: "10,10", options: "surface=app" }, { kind: "inspect", action: "app-ui" }] }), stderr: "", timedOut: false };
      }
      return { code: 0, stdout: JSON.stringify({ say: "Should not recover.", steps: [] }), stderr: "", timedOut: false };
    };
    await ctx.svc.orchestratorAsk("click in vibeforge");
    await until(() => ctx.svc.orchestratorView().turns.at(-1)?.plan === "done");
    expect(ctx.svc.orchestratorView().turns.at(-1)?.text).toBe(HUMAN_OVERRIDE_MESSAGE);
    expect(seenPrompts.length).toBe(beforeRecoveryPrompts + 1);

    await ctx.svc.close();
  });
});
