import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { guardComputerUseDriver, HyprlandWaylandDriver, X11Driver, type ComputerDriverOptions, type WebContentsLike } from "../../electron/computer-use.js";
import { ocrLabels, uniqueLabel } from "../../src/core/computer-vision.js";
import { matchDesktopWindow, parseHyprctlClients } from "../../src/core/computer-use.js";
import { computerStepIssue, describeComputerStep } from "../../src/shared/computer-use.js";
import { resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

const tsv = [
  "5\t1\t1\t1\t1\t1\t100\t50\t40\t20\t98\tSave",
  "5\t1\t1\t1\t1\t2\t150\t50\t50\t20\t93\tdraft",
  "5\t1\t1\t1\t1\t3\t400\t50\t60\t20\t90\tClose",
].join("\n");

function simulatedDesktop(options: Partial<ComputerDriverOptions> = {}) {
  const dataRoot = tempDir();
  const state = {
    clients: [
      { address: "0x12", title: "Notebook — April", initialTitle: "Notes", class: "chrome-notes.local__-Default", workspace: { name: "3" }, at: [2020, 30], size: [800, 600], focusHistoryID: 1 },
      { address: "0x34", title: "Home", initialTitle: "Home", class: "foot", workspace: { name: "1" }, at: [0, 0], size: [700, 500], focusHistoryID: 0 },
    ],
    acceptFocus: true, text: tsv, afterOcr: () => {}, afterInput: () => {}, paused: false,
  };
  const monitors = [
    { name: "internal", x: 0, y: 0, width: 1920, height: 1080, scale: 1, focused: true, activeWorkspace: { name: "1" } },
    { name: "external", x: 1920, y: 0, width: 2560, height: 1440, scale: 1.5, focused: false, activeWorkspace: { name: "3" } },
  ];
  const captures: string[][] = [];
  const moves: string[] = [];
  const input: string[][] = [];
  const audit: string[] = [];
  const focus = (address: string) => {
    for (const w of state.clients) w.focusHistoryID = w.address === address ? 0 : 1;
  };
  const driver = guardComputerUseDriver(new HyprlandWaylandDriver({
    dataRoot, getAppWebContents: () => null, getBrowserWebContents: () => null, uinputWritable: () => false,
    resolveBin: name => ["grim", "tesseract", "hyprctl", "wtype", "ydotool"].includes(name) ? name : null,
    execFileImpl: async (bin, args) => {
      let stdout = "";
      if (bin === "hyprctl") {
        if (args[1] === "clients") stdout = JSON.stringify(state.clients);
        if (args[1] === "monitors") stdout = JSON.stringify(monitors);
        if (args[0] === "status") stdout = "configProvider: lua";
        if (args[0] === "dispatch") {
          moves.push(args[1]);
          const address = /address:(0x\w+)/.exec(args[1])?.[1];
          if (address && state.acceptFocus) focus(address);
          const workspace = /workspace = "(\d+)"/.exec(args[1])?.[1];
          if (workspace) monitors[0].activeWorkspace.name = workspace;
        }
      } else if (bin === "grim") {
        captures.push(args);
        fs.writeFileSync(args.at(-1)!, "synthetic");
      } else if (bin === "tesseract") {
        expect(args.at(-1)).toBe("tsv");
        state.afterOcr();
        stdout = state.text;
      } else { input.push([bin, ...args]); state.afterInput(); }
      return { stdout, stderr: "" };
    },
    ...options,
  }), { isPaused: () => state.paused, onAudit: event => audit.push(event.summary) });
  const { svc, host, configRoot } = setup();
  host.computer = driver;
  const configure = (see = true, pointer = true, keys = true) => svc.saveSettings({
    computerUse: { ...svc.getSettings().computerUse, on: true, desktop: { see, pointer, keys }, browser: { see, pointer, keys } },
  });
  configure();
  const planner = vi.fn(async () => ({ stdout: "", stderr: "", code: 1, timedOut: false }));
  svc.orchestrator.runner = planner;
  const last = () => svc.orchestratorView().turns.at(-1)!;
  const ask = (text: string) => svc.orchestratorQuickAct(text);
  return { svc, ask, planner, last, driver, input, moves, state, focus, captures, audit, configure, monitors, configRoot };
}

function withPlanner(engine: string, mode: "go" | "plan" = "go") {
  const ctx = simulatedDesktop();
  const { svc, configRoot } = ctx;
  const file = path.join(configRoot, "engines.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  if (engine !== "local") rows.engines.push({ id: engine, label: engine, bin: "argy", args: [] });
  fs.writeFileSync(file, JSON.stringify(rows));
  svc.saveSettings({
    orchestrator: { ...svc.getSettings().orchestrator, engine: engine === "local" ? "claude" : engine, mode },
    ...(engine === "local" ? { local: { ...svc.getSettings().local, enabled: true, active: true, viby: "local" as const, url: "http://127.0.0.1:8080", model: "text-only" } } : {}),
  });
  return ctx;
}

describe("computer use independent of planner and model", () => {
  it.each(["codex", "claude", "grok", "agy", "local"])("preserves screen findings and coordinates through the %s adapter", async engine => {
    const { svc, last, moves, input, captures } = withPlanner(engine);
    const settings = svc.getSettings();
    const calls: string[] = [];
    const answer = (content: string) => {
      calls.push(content);
      if (engine === "local" && calls.length === 2) {
        return { code: 1, stderr: "Model does not support images", stdout: "", timedOut: false };
      }
      const steps = calls.length === 1 ? [
        { kind: "computer", action: "focus-window", target: "Notes" },
        { kind: "inspect", action: "screen", target: "Notes" },
      ] : [{ kind: "computer", action: "click", target: "150,60" }];
      return { code: 0, stdout: JSON.stringify({ say: "", steps }), stderr: "", timedOut: false };
    };
    svc.orchestrator.runner = async (argv, _cwd, _signal, _timeout, stdin) => answer(argv.join(" ") + (stdin ?? ""));
    svc.orchestrator.localRunner = async req => answer(JSON.stringify(req.messages));
    await svc.orchestratorAsk("Focus Notes and click Save draft");
    expect(calls).toHaveLength(engine === "local" ? 3 : 2);
    expect(calls.at(-1)).toContain("(150,60)");
    if (engine === "local") expect(calls[1]).toContain("image_url");
    if (["local", "grok", "agy"].includes(engine)) expect(calls.at(-1)).not.toMatch(/image_url|Saved screenshot:|Captured screen image/);
    await until(() => last().plan === "done");
    // Viby looked at Notes before asking (3.42.0), then this planner asked to look again anyway.
    expect(calls[0]).toMatch(/\(Before you answer, VibeForge looked at \\?"Notebook — April/);
    expect(captures).toHaveLength(2);
    expect(moves).toHaveLength(2);
    expect(moves[1]).toContain("2120, y = 70");
    expect(input).toEqual([["ydotool", "click", "0xC0"]]);
    expect(svc.getSettings()).toEqual(settings);
  });

  it("refuses saved coordinates after a thread is reloaded without its live desktop session", async () => {
    const { svc, last, input, moves, focus } = withPlanner("codex", "plan");
    focus("0x12");
    const steps = [
      { kind: "inspect", action: "screen", target: "Notes" },
      { kind: "computer", action: "click", target: "150,60" },
    ];
    svc.orchestrator.runner = async () => ({ code: 0, stdout: JSON.stringify({ say: "", steps: [steps.shift()] }), stderr: "", timedOut: false });
    await svc.orchestratorAsk("Find Save draft and click it");
    expect(last()).toMatchObject({ plan: "waiting", requiresComputerSession: true });
    const id = svc.orchestratorView().activeThreadId!;
    svc.orchestratorClear();
    svc.orchestratorSelectThread(id);
    await svc.orchestratorRun(last().id);
    expect(last().steps?.[0].error).toContain("window changed");
    expect(moves).toEqual([]);
    expect(input).toEqual([]);
  });

  it("does not retry a timeout or act on a failed planner's partial output", async () => {
    const { svc, input, moves, captures } = withPlanner("codex");
    let calls = 0;
    svc.orchestrator.runner = async () => {
      const first = ++calls === 1;
      const step = first ? { kind: "inspect", action: "screen" } : { kind: "computer", action: "click", target: "150,60" };
      return { code: first ? 0 : 1, stdout: JSON.stringify({ say: "", steps: [step] }), stderr: first ? "" : "Images are not supported", timedOut: !first };
    };
    await svc.orchestratorAsk("Check the screen and click the button");
    expect(calls).toBe(2);
    // Viby's own look at the window in front before asking, then the planner's.
    expect(captures).toHaveLength(2);
    expect(moves).toEqual([]);
    expect(input).toEqual([]);
  });

  it("finds an entire label across word boxes and refuses weak or ambiguous matches", () => {
    const items = ocrLabels(tsv, 1200, 900);
    expect(uniqueLabel(items, "  SAVE  draft ")).toMatchObject({ x: 150, y: 60 });
    expect(uniqueLabel(items, "Close")).toMatchObject({ x: 430, y: 60 });
    expect(() => uniqueLabel(items, "Save")).toThrow("one clear match");
    expect(() => uniqueLabel([...items, ...items], "Close")).toThrow("one clear match");
    expect(() => uniqueLabel(ocrLabels(tsv.replace("93", "42"), 1200, 900), "Save draft")).toThrow("one clear match");
    expect(ocrLabels(tsv, 10, 10)).toEqual([]);
    expect(uniqueLabel([{ x: 10, y: 20, label: "保 存" }], "保存").x).toBe(10);
    expect(computerStepIssue({ action: "click", target: "label:Save draft" })).toBeNull();
    expect(computerStepIssue({ action: "click", target: "Save draft" })).toBe("target");
    expect(describeComputerStep({ action: "click", target: "label:Save draft" })).toContain("Save draft");
  });

  it("uses installed language packs and only the active X11 client, rechecking focus before moving", async () => {
    const inputs: string[][] = [];
    const captures: string[] = [];
    const languages: string[] = [];
    let locale = "de-DE";
    let active = "101";
    const driver = new X11Driver({
      dataRoot: tempDir(), getBrowserWebContents: () => null, getAppWebContents: () => null,
      language: () => locale, resolveBin: name => name,
      execFileImpl: async (bin, args) => {
        let stdout = "";
        if (args[0] === "search") {
          expect(args.at(-1)).toBe(".+");
          stdout = "101";
        } else if (args[0] === "getwindowname") stdout = "Notes";
        else if (args[0] === "getwindowclassname") stdout = "notes";
        else if (args[0] === "getwindowgeometry") stdout = `WINDOW=${args.at(-1)}\nX=120\nY=30\nWIDTH=800\nHEIGHT=600`;
        else if (args[0] === "getactivewindow") {
          stdout = args.length === 1 ? active : `WINDOW=${active}\nX=120\nY=30\nWIDTH=800\nHEIGHT=600`;
        } else if (args[0] === "getmouselocation") stdout = "X=270\nY=90";
        else if (bin === "import") {
          expect(args.slice(0, 3)).toEqual(["-silent", "-window", "101"]);
          captures.push(args[3]);
          fs.writeFileSync(args[3], "sample");
        } else if (args[0] === "--list-langs") stdout = "eng\ndeu\nosd\n";
        else if (bin === "tesseract") {
          languages.push(args[args.indexOf("-l") + 1]);
          stdout = tsv;
          if (locale === "fr") active = "102";
        } else inputs.push(args);
        return { stdout, stderr: "" };
      },
    });
    const req = { action: "click", surface: "desktop", target: "label:Save draft", prompt: "" } as const;
    await driver.act({ ...req, action: "focus-window", target: "Notes" });
    await driver.act(req);
    locale = "fr";
    await expect(driver.act(req)).rejects.toThrow("window changed");
    expect(languages).toEqual(["deu+eng", "eng"]);
    expect(captures.map(file => fs.existsSync(file))).toEqual([false, false]);
    expect(inputs).toEqual([["windowactivate", "--sync", "101"], ["mousemove", "--window", "101", "150", "60"], ["click", "1"]]);
  });

  it("focuses an Omarchy web app by stable name, uses a scoped capture and clicks once at fractional scale", async () => {
    const { ask, captures, input, moves, planner, last, audit, state } = simulatedDesktop();
    const clients = parseHyprctlClients(JSON.stringify(state.clients));
    expect(matchDesktopWindow("notes.local", clients)?.address).toBe("0x12");
    expect((await ask('click "Save draft" in the Notes window')).reply).toContain("Clicked");
    expect(captures).toHaveLength(1);
    expect(captures[0].slice(0, 4)).toEqual(["-g", "2020,30 800x600", "-s", "1.5"]);
    expect(fs.existsSync(captures[0].at(-1)!)).toBe(false);
    expect(moves).toEqual(['hl.dsp.focus({ window = "address:0x12" })', "hl.dsp.cursor.move({ x = 2120, y = 70 })"]);
    expect(input).toEqual([["ydotool", "click", "0xC0"]]);
    expect(last().steps?.map(s => s.state)).toEqual(["done", "done"]);
    expect(audit.join(" ")).not.toMatch(/Save draft|Notebook/);
    expect(planner).not.toHaveBeenCalled();
  });

  it("blocks duplicate labels, offscreen windows, and focus changes during recognition", async () => {
    const { ask, input, captures, focus, moves, state, monitors } = simulatedDesktop();
    state.text = tsv + "\n" + tsv.replaceAll("5\t1\t1", "5\t1\t2");
    expect((await ask("click Close in the Notes window")).reply).toContain("one clear match");
    state.text = tsv;
    state.afterOcr = () => focus("0x34");
    expect((await ask("click Close in the Notes window")).reply).toContain("window changed");
    monitors[1].activeWorkspace.name = "8";
    expect((await ask("click Close in the Notes window")).reply).toContain("window changed");
    expect(captures).toHaveLength(2);
    expect(input).toEqual([]);
    expect(moves.every(line => line.includes("focus"))).toBe(true);
  });

  it("enforces both grants before a local label action and rechecks before input", async () => {
    const { ask, input, captures, configure, moves, state } = simulatedDesktop();
    configure(false);
    expect((await ask("click Close in the Notes window")).reply).toContain("See");
    configure(true, false);
    expect((await ask("click Close in the Notes window")).reply).toContain("Click and scroll");
    expect(captures).toEqual([]);
    expect(moves).toEqual([]);
    configure();
    state.afterOcr = () => { configure(true, false); };
    expect((await ask("click Close in the Notes window")).reply).toContain("Click and scroll");
    configure();
    state.afterOcr = () => { state.paused = true; };
    expect((await ask("click Close in the Notes window")).reply).toContain("locked");
    expect(input).toEqual([]);
    expect(moves.every(line => line.includes("focus"))).toBe(true);
  });

  it("keeps the Go gate and does not type when focus dispatch succeeded without focusing", async () => {
    const { svc, ask, last, moves, input, state, planner } = simulatedDesktop();
    svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, mode: "plan" } });
    state.acceptFocus = false;
    await ask('type "April summary" in the Notes window');
    expect(last().plan).toEqual("waiting");
    expect(moves).toEqual([]);
    await svc.orchestratorRun(last().id);
    expect(last().steps?.map(s => s.state)).toEqual(["failed", "skipped"]);
    expect(input).toEqual([]);
    expect(planner).not.toHaveBeenCalled();
  });

  it("handles window inventory, explicit keys, literal typing and native workspace switching", async () => {
    const { ask, input, moves, captures, planner, configure, audit } = simulatedDesktop();
    expect((await ask("Which windows are open?")).reply).toContain("foot on 1 (active)");
    expect((await ask("switch to Omarchy workspace 10")).reply).toBe("Switched to workspace 10.");
    expect(moves[0]).toContain('workspace = "10"');
    expect((await ask("Viby, switch to Omachi workspace three.")).reply).toBe("Switched to workspace 3.");
    await ask("press Control L in the Notes window");
    await ask('type "  April.md  " in the Notes window');
    // Keys go through the keyboard device, whose keycodes apps read; text through wtype.
    expect(input).toEqual([["ydotool", "key", "29:1", "38:1", "38:0", "29:0"], ["wtype", "-s", "10", "-d", "12", "--", "  April.md  "]]);
    expect(audit.join(" ")).not.toContain("April.md");
    expect(captures).toHaveLength(0);
    configure(false);
    expect((await ask("list open windows")).reply).toContain("See");
    expect(planner).not.toHaveBeenCalled();
  });

  it("handles a shortcut, literal and submit with one focus and no screenshot or planner", async () => {
    const { ask, captures, moves, planner, input, last } = simulatedDesktop();
    expect(await ask('press Control F then type "April" in the Notes window and press Enter')).toMatchObject({ handled: true });
    expect(last().steps?.map(s => s.state)).toEqual(["done", "done", "done"]);
    expect(moves).toEqual(['hl.dsp.focus({ window = "address:0x12" })']);
    expect(input).toEqual([["ydotool", "key", "29:1", "33:1", "33:0", "29:0"], ["wtype", "-s", "10", "-d", "12", "--", "April"], ["ydotool", "key", "28:1", "28:0"]]);
    expect(planner).not.toHaveBeenCalled();
    expect(captures).toHaveLength(0);
  });

  it("preflights later grants, stops on lost focus or revocation and takes fresh looks between clicks", async () => {
    const { ask, configure, input, state, focus, moves, last, captures, planner } = simulatedDesktop();
    const request = 'click Save draft then type "April" then press Enter in the Notes window';
    configure(true, true, false);
    await ask(request);
    expect(last().steps?.map(s => s.state)).toEqual(["failed", "skipped", "skipped", "skipped"]);
    expect(moves).toEqual([]);
    expect(captures).toEqual([]);
    configure();
    state.afterInput = () => focus("0x34");
    await ask(request);
    expect(last().steps?.map(s => s.state)).toEqual(["done", "done", "failed", "skipped"]);
    state.afterInput = () => configure(true, true, false);
    await ask(request);
    expect(last().steps?.map(s => s.state)).toEqual(["done", "done", "failed", "skipped"]);
    configure();
    state.afterInput = () => { state.text = tsv.replace("Close", "Publish"); };
    await ask("click Save draft then click Publish in the Notes window");
    expect(last().steps?.map(s => s.state)).toEqual(["done", "done", "done"]);
    expect(captures).toHaveLength(4);
    expect(input).toEqual(Array(4).fill(["ydotool", "click", "0xC0"]));
    expect(planner).not.toHaveBeenCalled();
  });

  it("keeps clipboard shortcuts after a screen read behind Go", async () => {
    const { ask, last, moves, input } = simulatedDesktop();
    await ask("click Save draft then press Ctrl+V in the Notes window");
    expect(last().plan).toBe("waiting");
    expect(moves).toEqual([]);
    expect(input).toEqual([]);
  });

  it("puts the wheel over the named window, without a screenshot", async () => {
    const { ask, captures, moves, input } = simulatedDesktop();
    expect((await ask("scroll down 4 in the Notes window")).reply).toBe("Scrolled down 4.");
    expect(moves[1]).toContain("x = 2420, y = 330");
    expect(input).toEqual([["ydotool", "mousemove", "-w", "--", "0", "4"]]);
    expect(captures).toEqual([]);
  });

  it("releases the mouse on interruption without replaying the drag", async () => {
    const calls: string[] = [];
    const { driver, state } = simulatedDesktop({
      resolveBin: bin => bin,
      execFileImpl: async (bin, args) => {
        if (bin !== "hyprctl") calls.push([bin, ...args].join(" "));
        if (args.includes("0x40")) state.paused = true;
        return { stdout: "", stderr: "" };
      },
    });
    await expect(driver.act({ action: "drag", surface: "desktop", target: "12,19 -> 36,50", prompt: "" })).rejects.toThrow("locked");
    expect(calls).toEqual(["ydotool click 0x40", "ydotool click 0x80"]);
  });

  it("keeps typed values out of failures and stops fallback input on lock", async () => {
    const calls: string[] = [];
    const { driver, state } = simulatedDesktop({
      execFileImpl: async (bin, args) => {
        calls.push(bin);
        if (calls.length > 2) state.paused = true;
        throw new Error("Command failed with " + args.join(" "));
      },
    });
    const request = { action: "type", surface: "desktop", target: "", prompt: "private note" } as const;
    await expect(driver.act(request)).rejects.not.toThrow("private note");
    await expect(driver.act(request)).rejects.toThrow("locked");
    expect(calls).toEqual(["wtype", "ydotool", "wtype"]);
  });

  it("keeps coordinate origins and keyboard focus scoped to one plan", async () => {
    const { driver, focus, state, moves, input } = simulatedDesktop();
    const a = driver.newSession!();
    const b = driver.newSession!();
    focus("0x12");
    const shot = await a.screenshot({ target: "Notes" });
    expect(shot.details).toContain('(150,60) "Save draft"');
    await b.screenshot();
    const req = { action: "click", surface: "desktop", target: "150,60", prompt: "" } as const;
    await a.act(req);
    expect(moves[0]).toContain("2120, y = 70");
    await expect(a.act({ ...req, target: "1200,900" })).rejects.toThrow("outside");
    state.clients[0].size = [300, 500];
    await expect(a.act(req)).rejects.toThrow("window changed");
    focus("0x34");
    await expect(a.act({ ...req, action: "key", prompt: "Enter" })).rejects.toThrow("window changed");
    expect(input).toHaveLength(1);
  });

  it("reads browser controls on demand, never using a saved center across a tab switch", async () => {
    const sendInputEvent = vi.fn();
    const wc = { sendInputEvent, executeJavaScript: async () => {
      current = { ...wc };
      return { vw: 900, vh: 800, items: [{ label: "Home", x: 70, y: 32 }] };
    } } as unknown as WebContentsLike;
    let current = wc;
    const { ask } = simulatedDesktop({ getBrowserWebContents: () => current });
    expect((await ask("click Home in the Browser Dock")).reply).toContain("not open");
    expect(sendInputEvent).not.toHaveBeenCalled();
  });

  it("binds a sequence of browser actions to its original tab", async () => {
    const sendInputEvent = vi.fn();
    let current = { sendInputEvent } as unknown as WebContentsLike;
    const { driver } = simulatedDesktop({ getBrowserWebContents: () => current });
    const session = driver.newSession!();
    const key = { action: "key", surface: "browser", target: "", prompt: "Tab" } as const;
    await session.act(key);
    current = { ...current };
    await expect(session.act(key)).rejects.toThrow("not open");
    expect(sendInputEvent).toHaveBeenCalledTimes(2);
    await driver.newSession!().act(key);
    expect(sendInputEvent).toHaveBeenCalledTimes(4);
  });

  it("leaves vague, hypothetical, or compound actions for conversation", () => {
    for (const words of ["what if I click Send in the Notes window?", "press ctrl+Q", "click 10,50 in the Browser Dock",
      "click Next and type yes in the Notes window", "click that", "type this in the Notes window", "press Escape",
      "workspace 4", "press Escape on workspace 4", "workspace 4, press ctrl+Q"]) {
      expect(resolveLocalReflex(words, { engines: [], running: [], workspaces: [] }), words).toBeNull();
    }
    // A numbered workspace is the desktop's, unless one of VibeForge's has that number in its name.
    const desktop = (words: string, workspaces: Array<{ id: string; name: string }> = []) =>
      resolveLocalReflex(words, { engines: [], running: [], workspaces } as never);
    expect(desktop("switch to workspace 4")).toMatchObject({ rawSteps: [{ action: "key", prompt: "Super+4" }] });
    expect(desktop("switch to workspace 4", [{ id: "m", name: "Mistrunner 4" }])).toBeNull();
    expect(desktop("go to workspace four", [{ id: "m", name: "Season Four" }])).toBeNull();
  });
});
