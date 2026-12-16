import { describe, expect, it, vi } from "vitest";
import { UnsupportedPlatformDriver, type WebContentsLike } from "../../electron/computer-use.js";
import { computerStepIssue, parseComputerLabel } from "../../src/shared/computer-use.js";
import { inventoryQuestion, mayTryLocal, resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import type { PlanContext } from "../../src/shared/orchestrator.js";
import { setup } from "./fixtures/service-harness.js";

const context: PlanContext = {
  engines: [],
  workspaces: [{ id: "w10", name: "project-10", folder: "/tmp/project-10", git: false }],
  running: [{ id: "pty-20", engine: "Codex", workspace: "project-10", folder: "/tmp/project-10", working: true, orchestrated: true }],
  routines: [{ id: "r-21", name: "deploy-21", schedule: "0 0 * * *", enabled: false }],
};

function computerSteps(said: string) {
  expect(mayTryLocal(said)).toBe(true);
  const result = resolveLocalReflex(said, context);
  if (result?.kind !== "steps" || result.tag !== "computer") throw new Error(said);
  for (const step of result.rawSteps) expect(computerStepIssue(step)).toBeNull();
  return result.rawSteps;
}

describe("precise computer reflexes", () => {
  it("uses the final scope and preserves the whole control name", () => {
    expect(computerSteps("click on Sign in in the Notes window")).toEqual([
      { kind: "computer", action: "focus-window", target: "Notes", options: "surface=desktop" },
      { kind: "computer", action: "click", target: "label:Sign in", options: "surface=desktop" },
    ]);
    expect(computerSteps('could you double-click "Save and close" on VibeForge?')).toEqual([
      { kind: "computer", action: "double-click", target: "label:Save and close", options: "surface=app" },
    ]);
  });

  it("distinguishes quoted text from instructions, preserving whitespace and punctuation", () => {
    const text = "  What if A and B? Then submit!  ";
    expect(computerSteps(`type “${text}” into the second Search in the browser dock and press enter`)).toEqual([
      { kind: "computer", action: "type", prompt: text, target: "label:Search", options: "surface=browser,nth=2,submit=true" },
    ]);
    expect(computerSteps('type "  hello  " into Search in the browser dock')[0].prompt).toBe("  hello  ");
    expect(computerSteps('type "hello and press enter" in VibeForge')).toEqual([
      { kind: "computer", action: "type", prompt: "hello and press enter", options: "surface=app" },
    ]);
  });

  it("passes explicit nearby labels and positions through to live control lookup", () => {
    const click = computerSteps('right click Delete near "Row Beta" in the browser dock')[0];
    expect(click).toEqual({ kind: "computer", action: "right-click", target: "label:Delete", options: "surface=browser,near=Row Beta" });
    expect(parseComputerLabel(click.target, click.options)).toEqual({ label: "Delete", near: "Row Beta" });
    const type = computerSteps('type "demo" into Name near Customer A in VibeForge')[0];
    expect(parseComputerLabel(type.target, type.options)).toEqual({ label: "Name", near: "Customer A" });
    const bottom = computerSteps("click the bottom Save in the browser dock")[0];
    expect(parseComputerLabel(bottom.target, bottom.options)).toEqual({ label: "Save", pos: "bottom" });
    const left = computerSteps('click the leftmost "Move near me" in VibeForge')[0];
    expect(parseComputerLabel(left.target, left.options)).toEqual({ label: "Move near me", pos: "left" });
    const top = computerSteps('type "Name" into the top Search in VibeForge')[0];
    expect(parseComputerLabel(top.target, top.options)).toEqual({ label: "Search", pos: "top" });
  });

  it("binds two to four explicit actions to one place without splitting quoted text", () => {
    expect(computerSteps('press Control L, then type "  A, then B?  " in the Firefox window and press Enter')).toEqual([
      { kind: "computer", action: "focus-window", target: "Firefox", options: "surface=desktop" },
      { kind: "computer", action: "key", prompt: "Control L", options: "surface=desktop" },
      { kind: "computer", action: "type", prompt: "  A, then B?  ", options: "surface=desktop,submit=true" },
    ]);
    expect(computerSteps('click "Here then there" then scroll up and then click the second Edit then type “abc” into Name in the Browser Dock')).toEqual([
      { kind: "computer", action: "click", target: "label:Here then there", options: "surface=browser" },
      { kind: "computer", action: "scroll", prompt: "up", options: "surface=browser" },
      { kind: "computer", action: "click", target: "label:Edit", options: "surface=browser,nth=2" },
      { kind: "computer", action: "type", target: "label:Name", prompt: "abc", options: "surface=browser" },
    ]);
    expect(computerSteps("Click Tasks then click Runs in VibeForge")).toHaveLength(2);
    expect(computerSteps('type "red then blue" in the Notes window')).toHaveLength(2);
  });

  it("looks up the live row after approval and sends the exact text and one Enter", async () => {
    const { svc, host, dataRoot } = setup();
    const sendInputEvent = vi.fn();
    const executeJavaScript = vi.fn();
    const browser: WebContentsLike = { capturePage: vi.fn(), executeJavaScript, sendInputEvent };
    host.computer = new UnsupportedPlatformDriver({ dataRoot, getAppWebContents: () => null, getBrowserWebContents: () => browser });
    const settings = svc.getSettings();
    svc.saveSettings({
      computerUse: { ...settings.computerUse, on: true, browser: { see: true, pointer: true, keys: true } },
      orchestrator: { ...settings.orchestrator, mode: "plan" },
    });
    const { handled } = await svc.orchestratorQuickAct('type " a? and b " into Search near Row B in the browser dock and submit');
    expect(handled).toBe(true);
    const plan = svc.orchestratorView().turns.at(-1)!;
    expect(plan.plan).toBe("waiting");
    expect(executeJavaScript).not.toHaveBeenCalled();
    expect(sendInputEvent).not.toHaveBeenCalled();
    executeJavaScript.mockResolvedValue({ vw: 500, vh: 300, items: [
      { label: "Search", x: 200, y: 40 },
      { label: "Search", x: 200, y: 190 },
      { label: "Row B", x: 50, y: 190 },
    ] });
    await svc.orchestratorRun(plan.id);
    const input = sendInputEvent.mock.calls.map(([event]) => event);
    expect(input.filter(e => e.type === "mouseDown")).toMatchObject([{ x: 200, y: 190 }]);
    expect(input.filter(e => e.type === "char").map(e => e.keyCode).join("")).toBe(" a? and b ");
    expect(input.filter(e => e.type === "keyDown")).toMatchObject([{ keyCode: "Return" }]);
  });

  it.each([
    "click Save in that window",
    "click Save in VibeForge？",
    "close the window",
    "focus window Notes, close Firefox window",
    "focus the current window",
    "move this window to workspace 4",
    "maximize that window",
    "click Delete not Save in VibeForge",
    "type hello into that in VibeForge",
    "type hello into Search into Name in VibeForge",
    "type hello in Search in the browser dock",
    "type hello, press enter in the browser dock",
    "click Delete in Notes window in Firefox window",
    'type "hello and goodnight" in the browser dock and click Send',
    'click "Save and close" in VibeForge?',
    'click "Save and close" in VibeForge if ready',
    'click "Save and close" in VibeForge and press Enter',
    'type "hello" into Name near "City,submit=true" in VibeForge',
    'type "one; two" in the Terminal window and submit',
    'click "   " on the desktop',
    'click "Name” in the browser dock',
    'click "Save#2" in VibeForge',
    "click Save near that in VibeForge",
    "click Save then close the Notes window",
    "click Save then type yes in the Notes window",
    "click Save then press Enter on the desktop",
    "type hello then press Enter in the Notes window",
    'press Super+2 then type "yes" in the Notes window',
    'press Alt Tab then type "yes" in the Notes window',
    "click Save in VibeForge then click Delete in the Notes window",
    "click Save then click Delete in the Notes window if needed",
    "click Save then click Delete then click Yes then click No then click More in VibeForge",
    "click Save then click Delete in VibeForge?",
    "click Save then click Delete in VibeForge and submit",
    "click Save then press Ctrl S in the active window",
    'type "hello then click Delete in the Notes window',
    'click Save then run tests in VibeForge',
    "click the second Save near Row A in VibeForge",
  ])("routes uncertain or compound request to planning: %s", (said) => {
    expect(resolveLocalReflex(said, context)).toBeNull();
  });
});

describe("local entity precision", () => {
  it("recognizes the same polite requests during context selection and command dispatch", () => {
    const said = "Viby, could you please list my workspaces?";
    expect(mayTryLocal(said)).toBe(true);
    expect(inventoryQuestion(said)).toBe("workspaces");
    expect(resolveLocalReflex(said, context)).toEqual({ kind: "answer", text: "Workspaces (1): project-10." });
    expect(resolveLocalReflex("Would you list open windows?", context)).toMatchObject({ rawSteps: [{ kind: "inspect", action: "windows" }] });
    expect(resolveLocalReflex("Could you list my workspaces and open Code?", context)).toBeNull();
    expect(resolveLocalReflex("go？", context, null, true)).toBeNull();
  });

  it.each(["open project-1", "stop Codex in project-1", "stop pty-2", "stop c", "run routine deploy-2", "open constructor"])(
    "refuses a misleading partial name in %s",
    (said) => expect(resolveLocalReflex(said, context)).toBeNull(),
  );

  it("counts aliases of one item once and still respects exact names and ties", () => {
    const routines = [context.routines![0], { ...context.routines![0], id: "r-2", name: "deploy-2" }];
    expect(resolveLocalReflex("run routine deploy-2", { ...context, routines })).toMatchObject({
      rawSteps: [{ kind: "routine", action: "run", target: "r-2" }],
    });
    expect(resolveLocalReflex("stop Cod", context)).toMatchObject({ rawSteps: [{ kind: "stop", target: "pty-20" }] });
    const running = [...context.running, { ...context.running[0], id: "pty-3", workspace: "Garden" }];
    expect(resolveLocalReflex("stop Cod", { ...context, running })).toBeNull();
    expect(resolveLocalReflex("read Garden", { ...context, running })).toMatchObject({ rawSteps: [{ kind: "read", target: "pty-3" }] });
  });
});
