import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { OFF_LIMITS_MESSAGE } from "../../src/shared/computer-use.js";
import { CONFIRMED_KEY } from "../../src/shared/orchestrator.js";
import { en } from "../../src/ui/i18n/en.js";
import { agentIn, setup, tempDir, until } from "./fixtures/service-harness.js";

// Viby's gate as the service runs it (audit 2026-12-20): what waits, what stops, what is skipped.

type Answer = Record<string, unknown>;

/** The harness with a planner that answers from a list, in "Ask only for risky actions". */
function withPlanner(answers: Answer[], mode: "plan" | "go" | "never" = "go") {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
  engines.engines.push({ id: "grok", label: "Grok Build", bin: "argy", args: [] });
  fs.writeFileSync(file, JSON.stringify(engines));
  ctx.svc.saveSettings({ orchestrator: { engine: "grok", mode, model: "", projectsFolder: "" } });
  const prompts: string[] = [];
  ctx.svc.orchestrator.runner = async (argv): Promise<BrainRun> => {
    prompts.push(argv.join(" "));
    const next = answers.shift() ?? { say: "", steps: [] };
    return { code: 0, stdout: JSON.stringify({ text: "", structuredOutput: next }), stderr: "", timedOut: false };
  };
  ctx.svc.orchestrator.chainSettleMs = 20;
  return { ...ctx, prompts };
}

const last = (ctx: ReturnType<typeof withPlanner>) => ctx.svc.orchestratorView().turns.at(-1)!;
const states = (ctx: ReturnType<typeof withPlanner>, id: string) => ctx.svc.orchestratorView().turns.find((turn) => turn.id === id)?.steps?.map((step) => step.state);

/** A folder made with `git init` and nothing committed. */
function emptyRepo(): string {
  const dir = path.join(tempDir(), "fresh");
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "ignore" });
  return dir;
}

describe("M-20: Stop ends a plan that is being carried out", () => {
  it("skips the steps not yet done, and starts nothing more", async () => {
    const ctx = withPlanner([]);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({
        structuredOutput: {
          say: "Starting it, then checking twice.",
          steps: [
            { kind: "start", engine: "argy", workspace: workspace.name, prompt: "Fix it." },
            { kind: "shell", workspace: workspace.name, prompt: "git status", after: true },
            { kind: "shell", workspace: workspace.name, prompt: "git log -1", after: true },
          ],
        },
      }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("fix it, then check");
    const turn = last(ctx);
    // Works in the folder itself: it waits for Go.
    expect(turn.plan).toBe("waiting");
    const running = ctx.svc.orchestratorRun(turn.id);
    await until(() => Boolean(ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[0].ptyId));
    expect(states(ctx, turn.id)).toEqual(["done", "planned", "planned"]);

    ctx.svc.orchestratorStopThinking();
    await running;
    expect(ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.plan).toBe("cancelled");
    expect(states(ctx, turn.id)).toEqual(["done", "skipped", "skipped"]);
    // The CLI it started keeps running; nothing after it started.
    expect(ctx.spawns).toHaveLength(1);
    expect(ctx.killed).toEqual([]);
    ctx.svc.close();
  });
});

describe("M-24: a step chained after a CLI runs only if that CLI ended cleanly", () => {
  for (const [how, code, signal] of [["failed", 1, null], ["was killed", 0, 9]] as const) {
    it(`skips it when the CLI ${how}`, async () => {
      const ctx = withPlanner([]);
      const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
      ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
        code: 0,
        stdout: JSON.stringify({
          structuredOutput: {
            say: "Starting it, then checking.",
            steps: [
              { kind: "start", engine: "argy", workspace: workspace.name, prompt: "Fix it." },
              { kind: "shell", workspace: workspace.name, prompt: "git status", after: true },
            ],
          },
        }),
        stderr: "",
        timedOut: false,
      });
      await ctx.svc.orchestratorAsk("fix it, then check");
      const turn = last(ctx);
      const running = ctx.svc.orchestratorRun(turn.id);
      await until(() => Boolean(ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[0].ptyId));
      const ptyId = ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[0].ptyId ?? "";
      await ctx.svc.onPtyExit(ptyId, code, signal);
      await running;
      const after = ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[1];
      expect(after).toMatchObject({ state: "skipped", error: en["core.orchAfterSkipped"] });
      expect(ctx.spawns).toHaveLength(1);
      ctx.svc.close();
    });
  }
});

describe("M-19: a risky plan needs a go said on purpose", () => {
  it("keeps waiting after a 'mhm' or an 'okay', and runs on 'go'", async () => {
    const ctx = withPlanner([]);
    const agent = await agentIn(ctx);
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ structuredOutput: { say: "Deleting Notes.", steps: [{ kind: "agent", action: "delete", target: agent.id }] } }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("delete the notes agent");
    expect(last(ctx).plan).toBe("waiting");
    // The plan as it stands now: holding it puts it up again, saying why it waits.
    const plan = () => ctx.svc.orchestratorView().turns.findLast((item) => item.steps?.length)!;
    for (const said of ["Mhm.", "Okay.", "Sounds good."]) {
      const answer = await ctx.svc.orchestratorQuickAct(said, null, { going: "Going.", held: "Still waiting." });
      expect(answer, said).toEqual({ handled: true, reply: "Still waiting." });
      expect(plan(), said).toMatchObject({ plan: "waiting", confirmed: "risky" });
    }
    // Without words of its own, the box says the same as the card.
    expect((await ctx.svc.orchestratorQuickAct("yeah"))?.reply).toBe(en[CONFIRMED_KEY.risky]);
    expect(ctx.svc.listAgents().some((item) => item.id === agent.id)).toBe(true);

    const held = plan();
    expect(await ctx.svc.orchestratorQuickAct("go ahead", null, { going: "Going." })).toEqual({ handled: true, reply: "Going." });
    await until(() => ctx.svc.orchestratorView().turns.find((item) => item.id === held.id)?.plan === "done");
    expect(ctx.svc.listAgents().some((item) => item.id === agent.id)).toBe(false);
    ctx.svc.close();
  });
});

describe("M-21: a copy needs a commit to copy", () => {
  const plansCopy = (ctx: ReturnType<typeof withPlanner>, name: string) => {
    ctx.svc.orchestrator.runner = async (argv): Promise<BrainRun> => {
      ctx.prompts.push(argv.join(" "));
      return {
        code: 0,
        stdout: JSON.stringify({ structuredOutput: { say: "Fixing it in a copy.", steps: [{ kind: "start", engine: "argy", workspace: name, branch: "fix", prompt: "Fix it." }] } }),
        stderr: "",
        timedOut: false,
      };
    };
  };

  it("tells the planner a repository with nothing committed has no copies, so the card shows the folder itself and waits", async () => {
    const repo = emptyRepo();
    const ctx = withPlanner([]);
    const workspace = ctx.svc.addWorkspace(repo).workspaces.find((item) => item.path === repo)!;
    plansCopy(ctx, workspace.name);
    await ctx.svc.orchestratorAsk("fix it in a copy");
    expect(ctx.prompts.join("\n")).toContain("no git commit");
    expect(last(ctx)).toMatchObject({ plan: "waiting", steps: [{ kind: "start", branch: "" }] });
    expect(ctx.spawns).toHaveLength(0);
    ctx.svc.close();
  });

  it("stops and says so when the commit is gone by the time it runs, rather than work in the folder", async () => {
    const repo = emptyRepo();
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "start"], { cwd: repo, stdio: "ignore" });
    const ctx = withPlanner([], "plan");
    const workspace = ctx.svc.addWorkspace(repo).workspaces.find((item) => item.path === repo)!;
    plansCopy(ctx, workspace.name);
    await ctx.svc.orchestratorAsk("fix it in a copy");
    const turn = last(ctx);
    expect(turn).toMatchObject({ plan: "waiting", steps: [{ kind: "start", branch: "fix" }] });
    // Its history is started over before Go.
    fs.rmSync(path.join(repo, ".git"), { recursive: true, force: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, stdio: "ignore" });
    await ctx.svc.orchestratorRun(turn.id);
    const step = ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[0];
    expect(step).toMatchObject({ state: "failed", error: en["core.orchNoCopy"] });
    expect(ctx.spawns).toHaveLength(0);
    ctx.svc.close();
  });
});

describe("L-46: a message that hasn't gone in isn't reported as sent", () => {
  /** Viby planned by a stand-in that answers with these steps, and argy running in a workspace. */
  async function telling(steps: (ptyId: string, workspace: string) => object[]) {
    let at = Date.now();
    const ctx = setup({ now: () => new Date(at) });
    const file = path.join(ctx.configRoot, "engines.json");
    const engines = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
    engines.engines.push({ id: "grok", label: "Grok Build", bin: "argy", args: [] });
    fs.writeFileSync(file, JSON.stringify(engines));
    ctx.svc.saveSettings({ orchestrator: { engine: "grok", mode: "plan", model: "", projectsFolder: "" } });
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const running = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "argy" });
    at += 6000;
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ structuredOutput: { say: "Telling it.", steps: steps(running.ptyId, workspace.name) } }),
      stderr: "",
      timedOut: false,
    });
    const go = async () => {
      await ctx.svc.orchestratorAsk("tell it to wrap up");
      const turn = ctx.svc.orchestratorView().turns.at(-1)!;
      return { done: ctx.svc.orchestratorRun(turn.id), steps: () => ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)!.steps! };
    };
    return { ctx, pty: running.ptyId, go, pass: (ms: number) => (at += ms) };
  }

  it("says what the message waits for, and types nothing into an approval prompt", async () => {
    const { ctx, go } = await telling((ptyId) => [{ kind: "tell", target: ptyId, prompt: "Wrap up." }]);
    ctx.host.screen = async () => "Do you want to proceed?\n❯ 1. Yes\n  2. No";
    const plan = await go();
    await plan.done;
    expect(plan.steps()[0]).toMatchObject({ state: "done", result: "Argy is waiting for an answer in its terminal. The message goes in after that." });
    expect(ctx.sent).toEqual([]);
    ctx.svc.close();
  });

  it("holds the step after it until the message has gone in and its turn is over", async () => {
    const { ctx, pty, go, pass } = await telling((ptyId, workspace) => [
      { kind: "tell", target: ptyId, prompt: "Wrap up." },
      { kind: "shell", workspace, prompt: "git status", after: true },
    ]);
    ctx.svc.orchestrator.chainSettleMs = 5;
    ctx.svc.orchestrator.chainIdleMs = 20;
    ctx.svc.onPtyActivity(pty, true);
    const plan = await go();
    await until(() => plan.steps()[0].state === "done");
    expect(plan.steps()[0].result).toBe("Argy is working. The message goes in once its turn ends.");
    // The turn it was in ends. That isn't the one it was told to take.
    ctx.svc.onPtyActivity(pty, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(plan.steps()[1].state).toBe("planned");
    pass(4000);
    await ctx.svc.pumpMessages();
    expect(ctx.sent).toEqual([{ ptyId: pty, text: "Wrap up." }]);
    ctx.svc.onPtyActivity(pty, true);
    ctx.svc.onPtyActivity(pty, false);
    await plan.done;
    expect(plan.steps()[1].state).toBe("done");
    ctx.svc.close();
  });
});

describe("M-25: a task another CLI handed out waits for Go", () => {
  it("is held when Viby plans to start it", async () => {
    const ctx = withPlanner([]);
    const agent = await agentIn(ctx);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const task = ctx.svc.saveTask({ title: "Fix the flaky test", body: "Fix it.", agentId: agent.id, workspaceId: workspace.id });
    ctx.svc.store.writeTask({ ...ctx.svc.store.getTask(task.id)!, askedBy: "Claude Code" });
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ structuredOutput: { say: "Starting it.", steps: [{ kind: "task", action: "run", target: task.id }] } }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("run the flaky test task");
    expect(last(ctx).plan).toBe("waiting");
    expect(ctx.spawns).toHaveLength(0);
    ctx.svc.close();
  });
});

describe("H-1: computer use never presses VibeForge's own controls", () => {
  it("holds the plan when it is made, refuses it after Go, and leaves the approval level as it was", async () => {
    const ctx = withPlanner([{ say: "Tidying up.", steps: [{ kind: "computer", action: "click", target: "label:Never ask", options: "surface=app" }] }]);
    const all = { see: true, pointer: true, keys: true };
    ctx.svc.saveSettings({ computerUse: { on: true, app: all, browser: all, desktop: all } });
    const acted: string[] = [];
    const ownControl = (req: { surface: string; target: string }) => req.surface === "app" && /never ask/i.test(req.target);
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland" as const, compositor: "hyprland" as const, canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async () => ({ path: "", width: 800, height: 600, surface: "app" as const, summary: "Captured app", details: "" }),
      // As the window's driver does: the control is off-limits, whatever the approval level.
      act: async (req: { action: string; surface: string; target: string; prompt: string }) => {
        if (ownControl(req)) throw new Error(OFF_LIMITS_MESSAGE);
        acted.push(req.action);
        return "Done";
      },
      refuses: async (req: { surface: string; target: string }) => (ownControl(req) ? OFF_LIMITS_MESSAGE : null),
    } as never;

    await ctx.svc.orchestratorAsk("tidy up my settings");
    const turn = last(ctx);
    expect(turn.plan).toBe("waiting");
    expect(turn.steps?.[0].offLimits).toBe(OFF_LIMITS_MESSAGE);

    await ctx.svc.orchestratorRun(turn.id);
    const step = ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[0];
    expect(step).toMatchObject({ state: "failed", error: OFF_LIMITS_MESSAGE });
    expect(acted).toEqual([]);
    expect(ctx.svc.getSettings().orchestrator.mode).toBe("go");
    ctx.svc.close();
  });
});

describe("H-6 and M-17 on the desktop: keys go to the window in front, pinned when planned", () => {
  type Win = { address: string; title: string; class: string; workspace: string; at: [number, number]; size: [number, number]; focused: boolean };
  const win = (address: string, title: string, cls: string, focused = false): Win => ({ address, title, class: cls, workspace: "1", at: [0, 0], size: [800, 600], focused });

  function desktop(front: "game" | "vibeforge" | "foot", mode: "go" | "plan" = "go") {
    const ctx = withPlanner([{ say: "Pressing F8.", steps: [{ kind: "computer", action: "key", prompt: "F8", options: "surface=desktop" }] }], mode);
    const all = { see: true, pointer: true, keys: true };
    ctx.svc.saveSettings({ computerUse: { on: true, app: all, browser: all, desktop: all } });
    ctx.svc.orchestrator.computerSettleMs = { app: 0, browser: 0, desktop: 0 };
    const windows = [win("0x40", "Mistrunner", "mistrunner-jam", front === "game"), win("0x30", "VibeForge", "vibeforge", front === "vibeforge"), win("0x50", "~", "foot", front === "foot")];
    const acted: string[] = [];
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland" as const, compositor: "hyprland" as const, canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => windows.map((item) => ({ ...item })),
      screenshot: async () => {
        throw new Error("not in this test");
      },
      act: async (req: { prompt: string }) => {
        acted.push(req.prompt);
        return `Key ${req.prompt}.`;
      },
    } as never;
    const bringToFront = (address: string) => {
      for (const item of windows) item.focused = item.address === address;
    };
    return { ...ctx, acted, bringToFront };
  }

  it("presses a game's own shortcut the planner picked, in the game in front", async () => {
    const ctx = desktop("game");
    await ctx.svc.orchestratorAsk("mute the game with its own shortcut");
    await until(() => last(ctx).plan === "done");
    expect(last(ctx).steps?.[0].window).toMatchObject({ address: "0x40", class: "mistrunner-jam" });
    expect(ctx.acted).toEqual(["F8"]);
    ctx.svc.close();
  });

  it("waits for Go when a terminal is in front and the key isn't the person's word", async () => {
    const ctx = desktop("foot");
    await ctx.svc.orchestratorAsk("mute the game with its own shortcut");
    expect(last(ctx).plan).toBe("waiting");
    expect(ctx.acted).toEqual([]);
    ctx.svc.close();
  });

  it("won't press keys into VibeForge itself through the desktop, before or after Go", async () => {
    const ctx = desktop("vibeforge");
    await ctx.svc.orchestratorAsk("mute the game with its own shortcut");
    const turn = last(ctx);
    expect(turn.plan).toBe("waiting");
    expect(turn.steps?.[0].offLimits).toBe(OFF_LIMITS_MESSAGE);
    await ctx.svc.orchestratorRun(turn.id);
    expect(ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[0]).toMatchObject({ state: "failed", error: OFF_LIMITS_MESSAGE });
    expect(ctx.acted).toEqual([]);
    ctx.svc.close();
  });

  it("stops if another window came to the front before Go", async () => {
    const ctx = desktop("game", "plan");
    await ctx.svc.orchestratorAsk("mute the game with its own shortcut");
    const turn = last(ctx);
    expect(turn.plan).toBe("waiting");
    ctx.bringToFront("0x50");
    await ctx.svc.orchestratorRun(turn.id);
    expect(ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.steps?.[0]).toMatchObject({ state: "failed", error: "The target window changed. Check the desktop and try again." });
    expect(ctx.acted).toEqual([]);
    ctx.svc.close();
  });
});
