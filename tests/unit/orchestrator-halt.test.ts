import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { setup as setupService, until } from "./fixtures/service-harness.js";

describe("Emergency Lockdown and a plan Viby is carrying out", () => {
  it("runs no further step once halted, and leaves a plan still waiting for Go alone", async () => {
    const ctx = setupService();
    const enginesFile = path.join(ctx.configRoot, "engines.json");
    const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
    engines.engines.push({ id: "grok", label: "Grok Build", bin: "argy", args: [] });
    fs.writeFileSync(enginesFile, JSON.stringify(engines));
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "grok", mode: "plan" } });
    const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];

    const answers: Array<Record<string, unknown>> = [
      {
        say: "Three shells.",
        steps: [
          { kind: "shell", workspace: ws.name, prompt: "echo one" },
          { kind: "shell", workspace: ws.name, prompt: "echo two" },
          { kind: "shell", workspace: ws.name, prompt: "echo three" },
        ],
      },
      { say: "One more.", steps: [{ kind: "shell", workspace: ws.name, prompt: "echo later" }] },
    ];
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ text: "", structuredOutput: answers.shift() ?? { say: "", steps: [] } }),
      stderr: "",
      timedOut: false,
    });

    // The first terminal takes its time to open, so the plan is caught mid-run.
    const spawn = ctx.host.spawn.bind(ctx.host);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = 0;
    ctx.host.spawn = async (request) => {
      asked += 1;
      if (asked === 1) await held;
      return spawn(request);
    };

    await ctx.svc.orchestratorAsk("run three things");
    const running = ctx.svc.orchestratorView().turns.at(-1)!;
    const work = ctx.svc.orchestratorRun(running.id);
    await until(() => asked === 1);

    ctx.svc.orchestrator.halt();
    release();
    await work;

    const after = ctx.svc.orchestratorView().turns.find((turn) => turn.id === running.id)!;
    expect(asked).toBe(1);
    expect(after.plan).toBe("cancelled");
    expect(after.steps?.slice(1).map((step) => step.state)).toEqual(["skipped", "skipped"]);

    // A plan that only waits for Go is not a plan being carried out: it still waits.
    await ctx.svc.orchestratorAsk("and one more");
    const waiting = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(waiting.plan).toBe("waiting");
    ctx.svc.orchestrator.halt();
    expect(ctx.svc.orchestratorView().turns.at(-1)!.plan).toBe("waiting");
  });
});
