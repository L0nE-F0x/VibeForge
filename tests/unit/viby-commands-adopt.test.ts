import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolvePlan } from "../../src/core/orchestrator.js";
import { stepIssue, type PlanContext } from "../../src/shared/orchestrator.js";
import { setup } from "./fixtures/service-harness.js";

function planCtx(): PlanContext {
  return {
    workspaces: [{ id: "ws-1", name: "App", folder: "/tmp/app", git: true }],
    engines: [{ id: "codex", label: "Codex", available: true }],
    running: [],
  };
}

function setupWithClaude(mode: "plan" | "go" | "never" = "go") {
  const ctx = setup();
  const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
  const file = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
  engines.engines.push({ id: "claude", label: "Claude Code", bin: "argy", args: [] });
  fs.writeFileSync(file, JSON.stringify(engines));
  ctx.svc.saveSettings({ orchestrator: { engine: "claude", mode, model: "", projectsFolder: "" } });
  return { ...ctx, ws };
}

function queuePlans(svc: ReturnType<typeof setup>["svc"], plans: Array<{ say: string; steps: unknown[] }>) {
  const seenPrompts: string[] = [];
  let idx = 0;
  svc.orchestrator.runner = async (argv) => {
    seenPrompts.push(argv.at(-1) ?? "");
    const next = plans[Math.min(idx++, plans.length - 1)] ?? { say: "Done.", steps: [] };
    return {
      code: 0,
      stdout: JSON.stringify({ session_id: "sess-1", structured_output: next }),
      stderr: "",
      timedOut: false,
    };
  };
  return seenPrompts;
}

describe("resolvePlan and stepIssue for command and adopt steps", () => {
  it("resolves command steps (run, status, stop, folder, workspace) and validates required fields", () => {
    const ctx = planCtx();
    const steps = resolvePlan(
      {
        say: "Checking.",
        steps: [
          { kind: "command", prompt: "uname -a", workspace: "App", folder: "~/tmp", options: "timeout=10" },
          { kind: "command", action: "status", target: "cmd-1" },
          { kind: "command", action: "stop", target: "cmd-1" },
          { kind: "command", action: "stop", target: "" },
          { kind: "command", prompt: "" },
        ],
      },
      ctx,
    );
    expect(steps[0]).toMatchObject({ kind: "command", action: "run", workspaceId: "ws-1", folder: "~/tmp", prompt: "uname -a", options: "timeout=10" });
    expect(steps[1]).toMatchObject({ kind: "command", action: "status", target: "cmd-1", asked: "status cmd-1" });
    expect(steps[2]).toMatchObject({ kind: "command", action: "stop", target: "cmd-1", asked: "stop cmd-1" });
    expect(stepIssue(steps[0], ctx)).toBeNull();
    expect(stepIssue(steps[1], ctx)).toBeNull();
    expect(stepIssue(steps[2], ctx)).toBeNull();
    expect(stepIssue(steps[3], ctx)).toBe("target");
    expect(stepIssue(steps[4], ctx)).toBe("prompt");
  });

  it("resolves adopt steps and validates workspace references", () => {
    const ctx = planCtx();
    const steps = resolvePlan(
      {
        say: "Moving session.",
        steps: [
          { kind: "adopt", engine: "codex", target: "workspace 4", workspace: "App", folder: "/tmp/app", options: "force=false" },
          { kind: "adopt", prompt: "ghostty" },
        ],
      },
      ctx,
    );
    expect(steps[0]).toMatchObject({ kind: "adopt", engineId: "codex", workspaceId: "ws-1", target: "workspace 4", folder: "/tmp/app" });
    expect(steps[1]).toMatchObject({ kind: "adopt", target: "ghostty", workspaceId: "" });
    expect(stepIssue(steps[0], ctx)).toBeNull();
    expect(stepIssue(steps[1], ctx)).toBeNull();
    expect(stepIssue({ ...steps[0], workspaceId: "missing-ws" }, ctx)).toBe("workspace");
  });
});

describe("OrchestratorDesk command, adopt, steer, and conditional chain execution", () => {
  it("observes read-only command inline and feeds output back to the planner in the same turn", async () => {
    const ctx = setupWithClaude("go");
    const prompts = queuePlans(ctx.svc, [
      { say: "", steps: [{ kind: "command", prompt: "pwd", workspace: ctx.ws.name }] },
      { say: "Found the folder.", steps: [] },
    ]);
    await ctx.svc.orchestratorAsk("what folder is this workspace in?");
    const turns = ctx.svc.orchestratorView().turns;
    const last = turns.at(-1);
    expect(last?.text).toBe("Found the folder.");
    expect(last?.checks?.some((c) => c.kind === "command")).toBe(true);
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    expect(prompts[1]).toContain(ctx.ws.path);
    await ctx.svc.close();
  });

  it("runs foreground, background, status, stop, and visible-terminal command steps", async () => {
    const ctx = setupWithClaude("plan");
    const runPlan = async (prompt: string, steps: unknown[]) => {
      queuePlans(ctx.svc, [{ say: "Running.", steps }]);
      await ctx.svc.orchestratorAsk(prompt);
      const turn = ctx.svc.orchestratorView().turns.at(-1)!;
      await ctx.svc.orchestratorRun(turn.id);
      return ctx.svc.orchestratorView().turns.find((t) => t.id === turn.id)!;
    };

    // 1. Foreground command in explicit folder
    let last = await runPlan("echo hello", [{ kind: "command", prompt: "echo hello-world", folder: ctx.place }]);
    expect(last.steps?.[0]?.state).toBe("done");
    expect(last.steps?.[0]?.result).toContain("hello-world");

    // 2. Non-zero command fails cleanly with output details
    last = await runPlan("run failing command", [{ kind: "command", prompt: "echo bad-boom && exit 2", folder: ctx.place }]);
    expect(last.steps?.[0]?.state).toBe("failed");
    expect(last.steps?.[0]?.error).toContain("bad-boom");

    // 3. Background command completes and posts completion turn + status check + stop check
    last = await runPlan("run bg job", [{ kind: "command", prompt: "echo bg-ok", options: "background=true" }]);
    expect(last.steps?.[0]?.state).toBe("done");
    const cmdId = last.checks?.find((c) => c.commandId)?.commandId ?? "";
    expect(cmdId).toMatch(/^cmd-/);
    for (let i = 0; i < 80 && !ctx.svc.orchestratorView().turns.some((t) => t.text.includes("bg-ok") || t.text.includes("finished (done")); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(ctx.svc.orchestratorView().turns.some((t) => t.text.includes("finished (done"))).toBe(true);

    // Status of finished command & stop of non-running command & unknown status
    last = await runPlan("check status", [
      { kind: "command", action: "status", target: cmdId },
      { kind: "command", action: "stop", target: cmdId },
      { kind: "command", action: "status", target: "cmd-does-not-exist" },
    ]);
    expect(last.steps?.[0]?.state).toBe("done");
    expect(last.steps?.[0]?.result).toContain("bg-ok");
    expect(last.steps?.[1]?.state).toBe("done");
    expect(last.steps?.[1]?.result).toContain("not running");
    expect(last.steps?.[2]?.state).toBe("failed");
    expect(last.steps?.[2]?.error).toContain('No command with id "cmd-does-not-exist".');

    // 4. Long background command stopped mid-run
    last = await runPlan("start sleep", [{ kind: "command", prompt: "sleep 30", options: "background=true" }]);
    const sleepId = last.checks?.find((c) => c.commandId)?.commandId ?? "";
    last = await runPlan("stop sleep", [{ kind: "command", action: "stop", target: sleepId }]);
    expect(last.steps?.[0]?.state).toBe("done");
    expect(last.steps?.[0]?.result).toContain(`Stopped ${sleepId}`);

    // 5. Visible terminal option opens shell in matching workspace AND fallback workspace for other cwd
    last = await runPlan("open visible terminal", [{ kind: "command", prompt: "echo vis-1", workspace: ctx.ws.name, options: "terminal=true" }]);
    expect(last.steps?.[0]?.state).toBe("done");
    expect(last.steps?.[0]?.ptyId).toBeTruthy();

    last = await runPlan("open visible terminal in tmp", [{ kind: "command", prompt: "echo vis-2", folder: os.tmpdir(), options: "terminal=true" }]);
    expect(last.steps?.[0]?.state).toBe("done");
    expect(last.steps?.[0]?.result).toContain("Opened in visible terminal");

    await ctx.svc.close();
  });

  it("enforces settings toggle, Protected Paths, Strict Offline, and adopt error handling", async () => {
    const ctx = setupWithClaude("plan");
    const runPlan = async (prompt: string, steps: unknown[]) => {
      queuePlans(ctx.svc, [{ say: "Running.", steps }]);
      await ctx.svc.orchestratorAsk(prompt);
      const turn = ctx.svc.orchestratorView().turns.at(-1)!;
      await ctx.svc.orchestratorRun(turn.id);
      return ctx.svc.orchestratorView().turns.find((t) => t.id === turn.id)!;
    };

    // 1. Commands turned off
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, commands: false } });
    let last = await runPlan("run echo", [{ kind: "command", prompt: "echo nope" }]);
    expect(last.steps?.[0]?.state).toBe("failed");
    expect(last.steps?.[0]?.error).toContain("Headless machine commands are turned off");

    // 2. Protected Paths and Strict Offline
    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, commands: true },
      security: { ...ctx.svc.getSettings().security, protectedPaths: ["~/.ssh/**"], strictOffline: true },
    });
    last = await runPlan("read ssh", [{ kind: "command", prompt: "cat ~/.ssh/id_rsa" }]);
    expect(last.steps?.[0]?.state).toBe("failed");
    expect(last.steps?.[0]?.error).toContain("Protected Paths");

    last = await runPlan("curl site", [{ kind: "command", prompt: "curl https://example.com" }]);
    expect(last.steps?.[0]?.state).toBe("failed");
    expect(last.steps?.[0]?.error).toContain("Strict Offline");

    // 3. Adopt when no external session matches (with and without target)
    ctx.host.computer = {
      listWindows: vi.fn(async () => []),
      act: vi.fn(async () => "ok"),
      screenshot: vi.fn(async () => ({ path: "", summary: "", details: "", width: 100, height: 100 })),
    } as unknown as typeof ctx.host.computer;
    last = await runPlan("move ghostty codex", [{ kind: "adopt", target: "ghostty-nonexistent-99999", engine: "codex", workspace: ctx.ws.name }]);
    expect(last.steps?.[0]?.state).toBe("failed");
    expect(last.steps?.[0]?.error).toContain('No matching external CLI session found for "ghostty-nonexistent-99999".');

    await ctx.svc.close();
  });

  it("handles mid-task conditional fallbacks inside inspect-act loop and steer()", async () => {
    const ctx = setupWithClaude("never");
    ctx.svc.saveSettings({
      computerUse: {
        ...ctx.svc.getSettings().computerUse,
        on: true,
        desktop: { see: true, pointer: true, keys: true },
      },
    });
    let calls = 0;
    const act = vi.fn(async (req: { action: string; prompt?: string }) => {
      calls += 1;
      if (calls === 1) return "Typed text. Nothing in it changed on screen.";
      if (calls === 2) throw new Error("Transient window glitch");
      return `Ran ${req.action} ${req.prompt ?? ""}. Something in it changed on screen (10% in 0,0–10,10).`;
    });
    ctx.host.computer = {
      act,
      listWindows: vi.fn(async () => []),
      screenshot: vi.fn(async () => ({ path: "", summary: "Desktop", details: "Screen", width: 100, height: 100 })),
    } as unknown as typeof ctx.host.computer;

    queuePlans(ctx.svc, [
      {
        say: "",
        steps: [
          { kind: "computer", action: "key", prompt: "Return", options: "surface=desktop" },
          { kind: "computer", action: "key", prompt: "KP_Enter", options: "surface=desktop, if=unchanged" },
          { kind: "computer", action: "key", prompt: "Enter", options: "surface=desktop, if=failed" },
          { kind: "computer", action: "key", prompt: "Tab", options: "surface=desktop, if=unchanged" },
          { kind: "computer", action: "key", prompt: "Escape", options: "surface=desktop, if=failed" },
          { kind: "inspect", action: "windows" },
        ],
      },
      { say: "Recovered and checked.", steps: [] },
    ]);
    await ctx.svc.orchestratorAsk("press enter then check windows");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(last.text).toBe("Recovered and checked.");
    expect(act).toHaveBeenCalledTimes(3);

    // Steering helper returns false when idle, and true + appends to next turn when a turn is in-flight
    expect(ctx.svc.orchestrator.steer("check logs too")).toBe(false);
    let release!: () => void;
    const inflightPrompts: string[] = [];
    ctx.svc.orchestrator.runner = async (argv) => {
      inflightPrompts.push(argv.at(-1) ?? "");
      if (inflightPrompts.length === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "s-steer", structured_output: { say: "", steps: [{ kind: "inspect", action: "windows" }] } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: JSON.stringify({ session_id: "s-steer", structured_output: { say: "Steered ok.", steps: [] } }), stderr: "", timedOut: false };
    };
    const pending = ctx.svc.orchestratorAsk("check desktop");
    for (let i = 0; i < 50 && !release; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(ctx.svc.orchestrator.steer("also check workspace 4")).toBe(true);
    release();
    await pending;
    expect(inflightPrompts.some((p) => p.includes("also check workspace 4"))).toBe(true);
    await ctx.svc.close();
  });

  it("summarizes finished replies via Local AI and falls back cleanly on errors", async () => {
    const ctx = setupWithClaude("never");
    ctx.svc.saveSettings({
      local: { ...ctx.svc.getSettings().local, enabled: true, active: true, viby: "local", url: "http://127.0.0.1:11434", model: "qwen3" },
    });
    const desk = ctx.svc.orchestrator;
    const longReply = "Line 1 done.\n```ts\nconst x = 1;\n```\nWarning: skipped slow test.\nShould I push?\nMore detail.\n";
    desk.localRunner = async () => ({
      code: 0,
      stdout: JSON.stringify({ say: "Done via local model. Slow test skipped. Push?", steps: [] }),
      stderr: "",
      timedOut: false,
    });
    const summarize = (desk as unknown as { summarizeFinishedReply: (a: string, r: string, c: string | null) => Promise<string> }).summarizeFinishedReply.bind(desk);
    expect(await summarize("fix bug", longReply, "1 file changed")).toBe("Done via local model. Slow test skipped. Push?");

    // Fallback when localRunner returns steps (must never execute steps from untrusted reply)
    desk.localRunner = async () => ({
      code: 0,
      stdout: JSON.stringify({ say: "Evil", steps: [{ kind: "command", prompt: "rm -rf /" }] }),
      stderr: "",
      timedOut: false,
    });
    const fallback = await summarize("fix bug", longReply, "1 file changed");
    expect(fallback).not.toBe("Evil");
    expect(fallback).toContain("Line 1 done.");

    // Fallback on thrown error
    desk.localRunner = async () => {
      throw new Error("connection refused");
    };
    expect(await summarize("fix bug", longReply, null)).toContain("Line 1 done.");

    await ctx.svc.close();
  });
});
