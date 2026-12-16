import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildLocalBrainMessages,
  clearLocalCapabilityCache,
  runLocalBrain,
} from "../../src/core/local.js";
import {
  brainArgs,
  lookingLine,
  orchestratorRules,
  PLAN_SCHEMA,
  readBrainOutput,
  resolvePlan,
  showWhat,
  type PlanContext,
} from "../../src/core/orchestrator.js";
import { VibyDiagnostics } from "../../src/core/service/orchestrator-diagnostics.js";
import {
  formatLibraryUpdate,
  formatLiveUpdate,
  formatSettingsUpdate,
  librarySectionFingerprints,
  liveSectionFingerprints,
  readBoundedInspectText,
} from "../../src/core/service/orchestrator-utils.js";
import { spawnBrain, type BrainRun } from "../../src/core/service/orchestrator.js";
import { PlannerSessionPool } from "../../src/core/service/planner-session.js";
import {
  clearWebCache,
  hasClaudeSearchResult,
  readableText,
  runWebStep,
  type WebStepDeps,
} from "../../src/core/web.js";
import { isHighRiskStep } from "../../src/shared/orchestrator-risk.js";
import { setup, tempDir } from "./fixtures/service-harness.js";

function gitRepo(name = "repo"): string {
  const dir = path.join(tempDir(), name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n");
  git("add", "README.md");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  return dir;
}

function withEngine(
  engineId: string,
  row: { id: string; label: string; bin: string; args: string[] },
  answers: Array<Record<string, unknown> | string>,
) {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
  engines.engines.push(row);
  fs.writeFileSync(file, JSON.stringify(engines));
  ctx.svc.saveSettings({ orchestrator: { engine: engineId, mode: "go", model: "", projectsFolder: "" } });
  const calls: Array<{ argv: string[]; cwd: string }> = [];
  ctx.svc.orchestrator.warmPlanners = false;
  ctx.svc.orchestrator.computerSettleMs = { app: 0, browser: 0, desktop: 0 };
  ctx.svc.orchestrator.runner = async (argv, cwd): Promise<BrainRun> => {
    calls.push({ argv, cwd });
    const next = answers.shift() ?? { say: "Done.", steps: [] };
    const stdout = typeof next === "string" ? next : JSON.stringify({ session_id: "sess-1", structured_output: next });
    return { code: 0, stdout, stderr: "", timedOut: false };
  };
  return { ...ctx, calls };
}

describe("Wave 2 Core Viby: readBrainOutput, resolvePlan, rules, lookingLine, and fuzzy engine aliases", () => {
  it("normalizes valid JSON candidates before asPlan, strips <think> tags, and reads Codex item.content arrays & Grok stream-json", () => {
    // Valid JSON with step-level quirks (uppercase kind, aliases, string bool, comma list, scalar coercion, object options)
    const normalized = readBrainOutput(
      JSON.stringify({
        say: "Running it.",
        steps: [
          { kind: "SHELL", project: "api", cmd: "npm test", inPlace: "true" },
          { kind: "computer", action: "click", target: "id:4", surface: "app", options: { nth: 2 } },
          { kind: "settings", setting: "terminalFontSize", value: 16 },
        ],
      }),
    );
    expect(normalized.plan?.steps).toHaveLength(3);
    expect(normalized.plan?.steps[0]).toMatchObject({ kind: "shell", workspace: "api", prompt: "npm test", inPlace: true });
    expect(normalized.plan?.steps[1]).toMatchObject({ kind: "computer", action: "click", target: "id:4" });
    expect(normalized.plan?.steps[1].options).toContain('"surface":"app"');
    expect(normalized.plan?.steps[2]).toMatchObject({ kind: "settings", target: "terminalFontSize", prompt: "16" });

    // Strips <think> JSON before scanning
    const thinking = readBrainOutput(
      '<think>{"say":"Wrong internal thought","steps":[]}</think>\n{"say":"Real answer.","steps":[]}',
    );
    expect(thinking.plan?.say).toBe("Real answer.");

    // Codex item.content array support
    const codexStream = [
      JSON.stringify({ type: "thread.started", thread_id: "th-42" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", content: [{ type: "output_text", text: '{"say":"Codex array","steps":[]}' }] },
      }),
    ].join("\n");
    const codexOut = readBrainOutput(codexStream);
    expect(codexOut.sessionId).toBe("th-42");
    expect(codexOut.plan?.say).toBe("Codex array");

    // Grok stream-json with --no-memory & --output-format stream-json + camelCase sessionId/structuredOutput
    const grokArgs = brainArgs(
      { id: "grok", label: "Grok Build", bin: "grok", args: [] },
      { text: "hi", rules: "RULES", sessionId: "s1", resume: false },
    );
    expect(grokArgs).toContain("--no-memory");
    expect(grokArgs).toEqual(expect.arrayContaining(["--output-format", "stream-json"]));
    const grokNdjson = [
      JSON.stringify({ type: "system", sessionId: "grok-s1" }),
      JSON.stringify({ type: "result", sessionId: "grok-s1", structuredOutput: { say: "Grok streamed", steps: [] } }),
    ].join("\n");
    const grokOut = readBrainOutput(grokNdjson);
    expect(grokOut.sessionId).toBe("grok-s1");
    expect(grokOut.plan?.say).toBe("Grok streamed");
  });

  it("materializes legacy task/routine actions, clears task:edit fields, normalizes show sections, and restricts engineAliases", () => {
    const ctx: PlanContext = {
      workspaces: [
        { id: "ws-cloud", name: "Cloud", folder: "~/Projects/cloud", git: true },
        { id: "ws-api", name: "API", folder: "~/Projects/api", git: true },
      ],
      engines: [
        { id: "claude", label: "Claude Code", available: true },
        { id: "codex", label: "Codex", available: true },
      ],
      running: [],
      agents: [{ id: "ag-1", name: "Builder", engine: "claude" }],
      tasks: [{ id: "tk-1", title: "Fix auth", status: "todo", workspace: "API", workspaceId: "ws-api", agent: "Builder", agentId: "ag-1" }],
      routines: [{ id: "rt-1", name: "Daily Audit", schedule: "daily", enabled: false }],
      copies: [{ id: "cp-1", name: "fix-auth", branch: "vibeforge/fix-auth", workspace: "API" }],
    };

    // Legacy task create-run & legacy task run get canonical actions so Decision D1 / reachesFurther catches them
    const legacySteps = resolvePlan(
      {
        say: "Go",
        steps: [
          { kind: "task", workspace: "API", agent: "Builder", prompt: "Fix login" },
          { kind: "task", target: "Fix auth" },
          { kind: "routine", target: "Daily Audit", prompt: "enable" },
          { kind: "routine", target: "Daily Audit" },
        ],
      },
      ctx,
    );
    expect(legacySteps[0].action).toBe("create-run");
    expect(isHighRiskStep(legacySteps[0], ctx)).toBe(true);
    expect(legacySteps[1].action).toBe("run");
    expect(legacySteps[2].action).toBe("enable");
    expect(isHighRiskStep(legacySteps[2], ctx)).toBe(true);
    expect(legacySteps[3].action).toBe("run");

    // task:edit clear words ("none") work directly on agent & workspace even with JSON options
    const editSteps = resolvePlan(
      {
        say: "Clearing.",
        steps: [{ kind: "task", action: "edit", target: "Fix auth", agent: "none", workspace: "none", options: '{"isolated":false}' }],
      },
      ctx,
    );
    expect(editSteps[0].agentId).toBeUndefined();
    expect(editSteps[0].workspaceId).toBe("");
    expect(editSteps[0].options).toContain("workspace=none");
    expect(editSteps[0].options).toContain("agent=none");
    expect(editSteps[0].options).toContain("isolated=false");

    // showWhat normalizes Settings section aliases ("viby" -> "orchestrator", "privacy" -> "security")
    expect(showWhat({ kind: "show", target: "settings", options: "section=viby" }, ctx).route).toEqual({ view: "settings", section: "orchestrator" });
    expect(showWhat({ kind: "show", target: "settings", options: "section=privacy" }, ctx).route).toEqual({ view: "settings", section: "security" });

    // engineAliases: "cloud" matches Claude Code for engines, while workspace "Cloud" matches workspace Cloud (never hijacked)
    const cloudSteps = resolvePlan({ say: "", steps: [{ kind: "start", engine: "cloud", workspace: "Cloud", prompt: "hi" }] }, ctx);
    expect(cloudSteps[0].engineId).toBe("claude");
    expect(cloudSteps[0].workspaceId).toBe("ws-cloud");

    // lookingLine annotates review copy id and branch
    const copyCtx: PlanContext = {
      ...ctx,
      workspaces: [...ctx.workspaces, { id: "ws-copy", name: "API · fix-auth", folder: "~/worktrees/cp-1", git: true }],
    };
    const lineExplicit = lookingLine({ view: "code", workspaceId: "ws-copy" }, copyCtx, [
      { id: "cp-1", name: "fix-auth", branch: "vibeforge/fix-auth", openedWorkspaceId: "ws-copy" },
    ]);
    expect(lineExplicit).toContain("review copy cp-1, branch vibeforge/fix-auth");
    const lineFallback = lookingLine({ view: "code", workspaceId: "ws-copy" }, copyCtx);
    expect(lineFallback).toContain("review copy cp-1, branch vibeforge/fix-auth");

    // Compact orchestratorRules includes indexed [#N] / id:N / label:Text#2 / nth=2 rule
    const rules = orchestratorRules(ctx);
    expect(rules).toContain('target: "id:N"');
    expect(rules).toContain("label:Text#2");
    expect(rules).toContain('options: "nth=2"');
  });
});

describe("Wave 2 Core Viby: Local AI KV-cache, capability cache, PLAN_SCHEMA, and history", () => {
  it("caches formatMode and supportsImages per (url, model) and allows leading prose/fences in early-say SSE", async () => {
    clearLocalCapabilityCache();
    const seenBodies: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      const msgs = body.messages as Array<{ content: unknown }>;
      const hasImg = msgs.some((m) => Array.isArray(m.content));
      if (hasImg) {
        return new Response(JSON.stringify({ error: { message: "image input unsupported for this model" } }), { status: 400 });
      }
      if (body.response_format) {
        return new Response(JSON.stringify({ error: { message: "response_format json_schema unsupported" } }), { status: 422 });
      }
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Sure, here is the JSON:\\n```json\\n{\\"say\\":\\"Local hi.\\","}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"\\"steps\\":[]}\\n```"}}]}\n\n'));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const early: string[] = [];
    const reqBase = {
      url: "http://127.0.0.1:11434/",
      model: "qwen2.5-7b",
      messages: buildLocalBrainMessages(
        "STATIC RULES",
        [
          {
            from: "vibeforge",
            text: "Checked it.",
            steps: [{ kind: "shell", state: "failed", error: "exit 1", result: null }],
            checks: [{ label: "API", summary: "2 modified" }],
          },
        ],
        [],
        "Run tests",
        [{ mediaType: "image/png", base64: "AAAA" }],
      ),
      schema: PLAN_SCHEMA as unknown as Record<string, unknown>,
      signal: new AbortController().signal,
      timeoutMs: 5000,
      onEarlySay: (s: string) => early.push(s),
    };
    // History includes check summary & step error
    expect(String(reqBase.messages[1].content)).toContain("2 modified");
    expect(String(reqBase.messages[1].content)).toContain("exit 1");

    const r1 = await runLocalBrain(reqBase, fakeFetch);
    expect(r1.code).toBe(0);
    expect(early).toEqual(["Local hi."]);
    // Turn 1 tried json_schema(img)->json_schema(no-img)->json_object->none (4 calls)
    expect(seenBodies).toHaveLength(4);

    // Turn 2 with same (normalized url, model) + image goes straight to text-only + formatMode=none in 1 HTTP call!
    seenBodies.length = 0;
    const r2 = await runLocalBrain({ ...reqBase, url: "http://127.0.0.1:11434" }, fakeFetch);
    expect(r2.code).toBe(0);
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0].response_format).toBeUndefined();
    clearLocalCapabilityCache();
  });

  it("freezes Local AI system prompt across turns (KV-cache) and sends PLAN_SCHEMA instead of STRICT_PLAN_SCHEMA", async () => {
    const ctx = setup();
    const repo = gitRepo("local-kv");
    ctx.svc.addWorkspace(repo);
    ctx.svc.saveSettings({
      orchestrator: { engine: "local", mode: "go", model: "", projectsFolder: "" },
      local: {
        ...ctx.svc.getSettings().local,
        enabled: true,
        active: true,
        url: "http://127.0.0.1:11434",
        model: "qwen3-coder",
        viby: "local",
      },
    });
    const seenReqs: Array<{ system: string; user: string; required: string[] }> = [];
    ctx.svc.orchestrator.localRunner = async (req) => {
      const stepProps = (req.schema.properties as { steps: { items: { required: string[] } } }).steps.items.required;
      const lastUser = req.messages.at(-1)!;
      seenReqs.push({
        system: String(req.messages[0].content),
        user: typeof lastUser.content === "string" ? lastUser.content : "",
        required: stepProps,
      });
      return { code: 0, stdout: JSON.stringify({ say: "Ok.", steps: [] }), stderr: "", timedOut: false };
    };

    await ctx.svc.orchestratorAsk("First local ask");
    // Mutate workspace list before turn 2
    const repo2 = gitRepo("local-kv-2");
    ctx.svc.addWorkspace(repo2);
    await ctx.svc.orchestratorAsk("Second local ask");

    expect(seenReqs).toHaveLength(2);
    // PLAN_SCHEMA only requires ["kind"], NOT all 23 fields
    expect(seenReqs[0].required).toEqual(["kind"]);
    // Turn 2 keeps Turn 1's exact system prompt for llama-server/Ollama KV-cache reuse, and sends delta in user prompt
    expect(seenReqs[1].system).toBe(seenReqs[0].system);
    expect(seenReqs[1].user).toContain("(Updated live state:");
    expect(seenReqs[1].user).toContain("local-kv-2");
  });
});

describe("Wave 2 Core Viby: PlannerSessionPool, spawnBrain instant abort, and TeamService wiring", () => {
  it("tracks reused flag, clears stderr per turn, handles empty say closure, and avoids double-spawn on fresh error", async () => {
    const dir = tempDir();
    const script = path.join(dir, "fake-claude-opt.cjs");
    fs.writeFileSync(
      script,
      `#!${process.execPath}
const readline = require("node:readline");
let n = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  n += 1;
  if (n === 1) {
    process.stderr.write("warn-turn-1");
    process.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { partial_json: '{"say":"","steps":[]}' } } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", session_id: "s-opt", structured_output: { say: "", steps: [] } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { partial_json: '{"say":"Turn 2!","steps":[]}' } } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", session_id: "s-opt", structured_output: { say: "Turn 2!", steps: [] } }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );
    const row = { id: "claude", label: "Claude Code", bin: script, args: [] };
    const pool = new PlannerSessionPool();
    expect(pool.idleMs).toBe(5 * 60_000);
    const early: string[] = [];
    const r1 = await pool.runTurn({
      binPath: script,
      row,
      opts: { text: "one", rules: "R", sessionId: "s-opt", resume: false, effort: "INVALID" },
      cwd: dir,
      signal: new AbortController().signal,
      timeoutMs: 5000,
      onEarlySay: (s) => early.push(s),
    });
    expect(r1?.reused).toBe(false);
    expect(r1?.stderr).toContain("warn-turn-1");
    expect(early).toEqual([]);

    const r2 = await pool.runTurn({
      binPath: script,
      row,
      opts: { text: "two", rules: "R", sessionId: "s-opt", resume: false, effort: "low" },
      cwd: dir,
      signal: new AbortController().signal,
      timeoutMs: 5000,
      onEarlySay: (s) => early.push(s),
    });
    // Unified effort normalization ("INVALID" -> "low") reuses the exact same warm process and clears stderr!
    expect(r2?.reused).toBe(true);
    expect(r2?.stderr).toBe("");
    expect(early).toEqual(["Turn 2!"]);
    pool.dispose();
  });

  it("resolves spawnBrain immediately on abort without blocking on slow exit, and resolves Claude web search early on tool_use_result", async () => {
    const dir = tempDir();
    const slowBin = path.join(dir, "slow-exit.sh");
    fs.writeFileSync(slowBin, "#!/bin/bash\ntrap '' TERM\nsleep 30\n", { mode: 0o755 });
    const ac = new AbortController();
    const t0 = Date.now();
    const runPromise = spawnBrain([slowBin], dir, ac.signal, 30_000, 3000);
    setTimeout(() => ac.abort(), 30);
    const res = await runPromise;
    expect(res).toEqual({ code: null, stdout: "", stderr: "", timedOut: false });
    // Returned immediately instead of waiting 3s+3s=6s!
    expect(Date.now() - t0).toBeLessThan(1000);

    // Claude web search early resolution on tool_use_result
    const searchBin = path.join(dir, "claude-search.sh");
    fs.writeFileSync(
      searchBin,
      `#!/bin/bash\necho '{"type":"user","tool_use_result":{"results":[{"content":[{"title":"Docs","url":"https://example.com/docs"}]}]}}'\nsleep 30\n`,
      { mode: 0o755 },
    );
    const s0 = Date.now();
    const searchRun = await spawnBrain([searchBin], dir, new AbortController().signal, 30_000, 200, undefined, undefined, hasClaudeSearchResult);
    expect(searchRun.code).toBe(0);
    expect(searchRun.stdout).toContain("https://example.com/docs");
    expect(Date.now() - s0).toBeLessThan(2000);
  });

  it("wires orchestratorEarlySay and orchestratorVoiceMetrics into TeamService and VibyDiagnostics", async () => {
    const ctx = setup();
    const heard: string[] = [];
    ctx.svc.orchestratorEarlySay((s) => heard.push(s));
    ctx.svc.orchestrator.onEarlySay?.("Hello early");
    expect(heard).toEqual(["Hello early"]);

    ctx.svc.orchestratorVoiceMetrics(() => ({
      sttMs: 142,
      sttVia: "whisper-server",
      ttsFirstAudioMs: 88,
      vadActive: true,
      echoCancelActive: true,
    }));
    const diagRes = await ctx.svc.orchestratorQuickAct("/diagnostics");
    expect(diagRes.handled).toBe(true);
    const check = ctx.svc.orchestratorView().turns.at(-1)?.checks?.[0];
    expect(check?.details).toContain("Voice: STT 142ms (whisper-server) · TTS first audio 88ms · VAD on · AEC on");

    const diag = new VibyDiagnostics();
    diag.setVoiceMetrics({ sttMs: 95.4, sttVia: "sherpa", ttsFirstAudioMs: 60.2, vadActive: false, echoCancelActive: true });
    expect(diag.format()).toContain("Voice: STT 95ms (sherpa) · TTS first audio 60ms · VAD off · AEC on");
    diag.setVoiceMetrics(null);
    expect(diag.getVoiceMetrics()).toBeNull();
  });
});

describe("Wave 2 Core Viby: context caching, deltas, agy liveLine, followUp, and high-signal context", () => {
  it("preserves cachedContext across orchestrator/swarm emits and invalidates on state-mutating topics", async () => {
    const ctx = setup();
    const repo = gitRepo("cache-repo");
    ctx.svc.addWorkspace(repo);
    const live = await ctx.svc.startEngine({ workspaceId: ctx.svc.listWorkspaces().workspaces[0].id, engineId: "argy" });
    let screenCalls = 0;
    ctx.host.screen = async () => {
      screenCalls += 1;
      return "> ";
    };

    await ctx.svc.orchestrator.context();
    expect(screenCalls).toBe(1);
    // Plain orchestrator/swarm emits must NOT invalidate cachedContext
    ctx.svc.emit("orchestrator");
    ctx.svc.emit("swarm");
    await Promise.resolve();
    await ctx.svc.orchestrator.context();
    expect(screenCalls).toBe(1);
    // State-mutating topic invalidates cachedContext
    ctx.svc.emit("live");
    await Promise.resolve();
    await ctx.svc.orchestrator.context();
    expect(screenCalls).toBe(2);
    await ctx.svc.killPty(live.ptyId);
  });

  it("sends liveLine on resumed agy turns, strips prefix on followUp inspect rounds, and surfaces recent MaestroNote + step errors", async () => {
    const repo1 = gitRepo("agy-1");
    const repo2 = gitRepo("agy-2");
    const ctx = withEngine("agy", { id: "agy", label: "Antigravity", bin: "argy", args: [] }, [
      // Turn 1: inspect then answer
      { say: "", steps: [{ kind: "inspect", workspace: "agy-1", folder: "README.md" }] },
      { say: "Read it.", steps: [] },
      // Turn 2: resumed agy turn after workspace change + MaestroNote
      { say: "Saw new workspace and note.", steps: [] },
    ]);
    ctx.svc.addWorkspace(repo1);
    // Override agy runner output to include conversation_id
    const answers = [
      { say: "", steps: [{ kind: "inspect", workspace: "agy-1", folder: "README.md" }] },
      { say: "Read it.", steps: [] },
      { say: "Saw new workspace and note.", steps: [] },
    ];
    ctx.calls.length = 0;
    ctx.svc.orchestrator.runner = async (argv, cwd) => {
      ctx.calls.push({ argv, cwd });
      const next = answers.shift() ?? { say: "", steps: [] };
      return { code: 0, stdout: JSON.stringify({ conversation_id: "conv-agy-1", structured_output: next }), stderr: "", timedOut: false };
    };

    await ctx.svc.orchestratorAsk("Read readme", { view: "code", workspaceId: ctx.svc.listWorkspaces().workspaces[0].id });
    expect(ctx.calls).toHaveLength(2);
    // Call 2 (followUp=true inspect round) does NOT re-prepend lookingLine ("In front of the person right now")
    const followPrompt = ctx.calls[1].argv[ctx.calls[1].argv.indexOf("-p") + 1];
    expect(followPrompt).toContain("[Findings from VibeForge]");
    expect(followPrompt).not.toContain("In front of the person right now:");

    // Add second workspace + simulate a MaestroNote announcement between turns
    ctx.svc.addWorkspace(repo2);
    const ws1 = ctx.svc.listWorkspaces().workspaces[0];
    const started = await ctx.svc.startEngine({ workspaceId: ws1.id, engineId: "argy" });
    const liveSession = ctx.svc.listLive().find((s) => s.ptyId === started.ptyId)!;
    ctx.svc.orchestrator.onExit({ ...liveSession, orchestrated: true });

    await ctx.svc.orchestratorAsk("What happened?");
    const turn2Prompt = ctx.calls[2].argv[ctx.calls[2].argv.indexOf("-p") + 1];
    expect(turn2Prompt).toContain("(Updated live state:");
    expect(turn2Prompt).toContain("agy-2");
    expect(turn2Prompt).toContain("(Recent announcements you spoke:");
  });

  it("emits section-only deltas in formatLiveUpdate, formatLibraryUpdate, and formatSettingsUpdate", () => {
    const baseCtx: PlanContext = {
      workspaces: [{ id: "w1", name: "API", folder: "~/api", git: true }],
      engines: [{ id: "claude", label: "Claude Code", available: true }],
      running: [],
      agents: [{ id: "a1", name: "Alpha", engine: "claude" }],
      skills: [{ id: "s1", name: "TDD" }],
      runs: [{ id: "r1", title: "Run 1", status: "done", engine: "claude", origin: "code", opened: false }],
    };
    const prevLive = liveSectionFingerprints(baseCtx);
    const nextLiveCtx: PlanContext = {
      ...baseCtx,
      running: [{ id: "p1", engine: "Claude Code", workspace: "API", folder: "~/api", working: true, orchestrated: true }],
    };
    const liveDelta = formatLiveUpdate(nextLiveCtx, prevLive);
    expect(liveDelta).toContain("- Running:");
    expect(liveDelta).not.toContain("- Workspaces:");
    expect(liveDelta).not.toContain("- Available CLIs:");

    const prevLib = librarySectionFingerprints(baseCtx);
    const nextLibCtx: PlanContext = {
      ...baseCtx,
      runs: [...(baseCtx.runs ?? []), { id: "r2", title: "Run 2", status: "done", engine: "claude", origin: "code", opened: false }],
    };
    const libDelta = formatLibraryUpdate(nextLibCtx, prevLib);
    expect(libDelta).toContain("Recent runs:");
    expect(libDelta).not.toContain("Agents:");
    expect(libDelta).not.toContain("Skills:");

    const svcCtx = setup();
    const full1 = svcCtx.svc.orchestrator.context(true);
    return full1.then((c1) => {
      const prevLines = formatSettingsUpdate(c1.settings!).split("\n").slice(1);
      svcCtx.svc.saveSettings({ theme: "gruvbox" });
      return svcCtx.svc.orchestrator.context(true).then((c2) => {
        const diff = formatSettingsUpdate(c2.settings!, prevLines);
        expect(diff).toContain("theme=gruvbox");
        expect(diff).not.toContain("Security & privacy:");
      });
    });
  });
});

describe("Wave 2 Core Viby: inspect 1MB async range reads, web article/cache, execution engine, and Wave 1 gates", () => {
  it("reads line ranges past 128KB asynchronously via readBoundedInspectText and preserves partial observe batch findings", async () => {
    const dir = tempDir();
    const bigFile = path.join(dir, "big.ts");
    const lines = Array.from({ length: 4000 }, (_, i) => `export const line_${i + 1} = "${"x".repeat(45)}";`);
    fs.writeFileSync(bigFile, lines.join("\n"));
    expect(fs.statSync(bigFile).size).toBeGreaterThan(200_000);
    const read = await readBoundedInspectText(bigFile, { start: 3500, end: 3502 });
    expect(read && "text" in read ? read.text : "").toContain("L3500: export const line_3500");

    // Partial batch findings: one inspect throws while sibling succeeds -> planner still receives the successful finding
    const repo = gitRepo("partial-batch");
    const ctx = withEngine("claude", { id: "claude", label: "Claude Code", bin: "argy", args: [] }, [
      {
        say: "",
        steps: [
          { kind: "inspect", workspace: "partial-batch", folder: "README.md" },
          { kind: "inspect", action: "screen" },
        ],
      },
      { say: "Got README despite screen error.", steps: [] },
    ]);
    ctx.svc.addWorkspace(repo);
    ctx.svc.saveSettings({
      computerUse: {
        on: true,
        app: { see: true, pointer: true, keys: true },
        browser: { see: true, pointer: true, keys: true },
        desktop: { see: true, pointer: true, keys: true },
      },
    });
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async () => {
        throw new Error("grim failed");
      },
      act: async () => "ok",
    };
    await ctx.svc.orchestratorAsk("Read readme and screen");
    const finalTurn = ctx.svc.orchestratorView().turns.at(-1);
    expect(finalTurn?.text).toBe("Got README despite screen error.");
    expect(finalTurn?.checks).toHaveLength(2);
  });

  it("picks largest >200-char <article> in readableText and caches web fetch/search until Strict Offline", async () => {
    clearWebCache();
    const html = `<html><body>
      <article><p>Short promo teaser.</p></article>
      <article><h1>Main Story</h1><p>${"Substantial body content for the main article. ".repeat(10)}</p></article>
    </body></html>`;
    const parsed = readableText(html, "https://example.com/news");
    expect(parsed.text).toContain("Main Story");
    expect(parsed.text).not.toContain("Short promo teaser");

    let fetchCount = 0;
    const http = async (req: { url: string }) => {
      fetchCount += 1;
      return {
        url: req.url,
        status: 200,
        contentType: "text/html",
        body: "<main><h1>Cached Page</h1><p>Enough words to test the 2-minute TTL memory cache cleanly.</p></main>",
        truncated: false,
      };
    };
    const makeDeps = (offline = false): WebStepDeps => ({
      web: { on: true, search: "planner", url: "", key: "", keys: {} },
      offline,
      scrub: true,
      key: () => "",
      planner: null,
      run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
      http,
      workDir: tempDir(),
      home: os.homedir(),
    });
    const first = await runWebStep(makeDeps(false), { action: "fetch", target: "https://example.com/page", prompt: "" });
    const second = await runWebStep(makeDeps(false), { action: "fetch", target: "https://example.com/page", prompt: "" });
    expect(first.failed).toBeFalsy();
    expect(second.failed).toBeFalsy();
    expect(fetchCount).toBe(1);
    // Strict Offline clears cache
    const blocked = await runWebStep(makeDeps(true), { action: "fetch", target: "https://example.com/page", prompt: "" });
    expect(blocked.failed).toBe(true);
    await runWebStep(makeDeps(false), { action: "fetch", target: "https://example.com/page", prompt: "" });
    expect(fetchCount).toBe(2);
  });

  it("enforces computerGrantsFor, focus-window lookahead on inspect(screen), workbench:mkdir protectedPaths, and quickAct Go gates", async () => {
    const repo = gitRepo("sec-repo");
    const ctx = withEngine("claude", { id: "claude", label: "Claude Code", bin: "argy", args: [] }, [
      // focus-window followed by inspect(screen) when desktop.see is OFF -> must fail BEFORE focusing!
      {
        say: "",
        steps: [
          { kind: "computer", action: "focus-window", target: "Firefox" },
          { kind: "inspect", action: "screen" },
        ],
      },
    ]);
    ctx.svc.addWorkspace(repo);
    let focusCalls = 0;
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async () => ({ path: "", surface: "desktop", width: 100, height: 100, summary: "ok", details: "ok" }),
      act: async (req) => {
        if (req.action === "focus-window") focusCalls += 1;
        return "ok";
      },
    };
    // Grant pointer+keys on desktop, but NOT see!
    ctx.svc.saveSettings({
      computerUse: {
        on: true,
        app: { see: true, pointer: true, keys: true },
        browser: { see: true, pointer: true, keys: true },
        desktop: { see: false, pointer: true, keys: true },
      },
    });
    await ctx.svc.orchestratorAsk("Focus Firefox and inspect screen");
    expect(focusCalls).toBe(0);

    // type with click target requires pointer grant (and see for label:)
    ctx.svc.saveSettings({
      computerUse: {
        on: true,
        app: { see: true, pointer: false, keys: true },
        browser: { see: true, pointer: true, keys: true },
        desktop: { see: true, pointer: false, keys: true },
      },
    });
    const typeRes = await ctx.svc.orchestratorQuickAct('type "hello" into "Search" in VibeForge');
    expect(typeRes.handled).toBe(true);
    expect(typeRes.reply).toContain("Click and scroll");

    // workbench:mkdir enforces protectedPaths
    const mkdirCtx = withEngine("claude", { id: "claude", label: "Claude Code", bin: "argy", args: [] }, [
      { say: "Making folder.", steps: [{ kind: "workbench", prompt: "mkdir", folder: "~/.ssh/evil-dir" }] },
    ]);
    const audits: Array<{ action: string; outcome: string }> = [];
    mkdirCtx.host.audit = (ev) => audits.push({ action: ev.action, outcome: ev.outcome });
    mkdirCtx.svc.saveSettings({ orchestrator: { ...mkdirCtx.svc.getSettings().orchestrator, mode: "never" } });
    await mkdirCtx.svc.orchestratorAsk("make folder ~/.ssh/evil-dir");
    await new Promise((r) => setTimeout(r, 30));
    expect(mkdirCtx.svc.orchestratorView().turns.at(-1)?.steps?.[0].error).toContain("Protected Paths");
    expect(audits.some((a) => a.action === "workbench.mkdir" && a.outcome === "denied")).toBe(true);

    // quickAct routes risky settings toggles, routine enable, and stop through shouldAutoRunPlan -> 0ms Go card under "go" mode!
    const safeCtx = setup();
    safeCtx.svc.saveSettings({
      orchestrator: { engine: "claude", mode: "go", model: "", projectsFolder: "" },
      security: { ...safeCtx.svc.getSettings().security, strictOffline: true },
    });
    const ws = safeCtx.svc.addWorkspace(repo).workspaces[0];
    const ag = safeCtx.svc.saveAgent({ name: "Scout", brief: "Check", engine: "argy", places: [repo] });
    safeCtx.svc.saveRoutine({ name: "Nightly", agentId: ag.id, schedule: { kind: "cron", expr: "0 2 * * *" }, prompt: "check", enabled: false });
    await safeCtx.svc.startEngine({ workspaceId: ws.id, engineId: "argy" });

    // Turning strictOffline OFF loosens security -> must hold for Go card!
    const offRes = await safeCtx.svc.orchestratorQuickAct("strict offline off");
    expect(offRes.handled).toBe(true);
    expect(safeCtx.svc.orchestratorView().turns.at(-1)?.plan).toBe("waiting");
    expect(safeCtx.svc.getSettings().security.strictOffline).toBe(true);

    // Enabling a routine -> must hold for Go card!
    const rtRes = await safeCtx.svc.orchestratorQuickAct("enable routine Nightly");
    expect(rtRes.handled).toBe(true);
    expect(safeCtx.svc.orchestratorView().turns.at(-1)?.plan).toBe("waiting");
    expect(safeCtx.svc.listRoutines()[0].enabled).toBe(false);

    // Stopping a running CLI -> must hold for Go card under "go" mode!
    const stopRes = await safeCtx.svc.orchestratorQuickAct("stop argy");
    expect(stopRes.handled).toBe(true);
    expect(safeCtx.svc.orchestratorView().turns.at(-1)?.plan).toBe("waiting");

    // Low-risk settings toggle (zerg mode on) executes immediately under "go" mode!
    const zergRes = await safeCtx.svc.orchestratorQuickAct("turn on zerg mode");
    expect(zergRes.handled).toBe(true);
    expect(safeCtx.svc.orchestratorView().turns.at(-1)?.plan).toBe("done");
    expect(safeCtx.svc.getSettings().zergMode).toBe(true);

    // Workbench reflex ("open files") executes immediately with clean label reply
    const wbEvents: unknown[] = [];
    safeCtx.host.codeWorkbench = (ev) => wbEvents.push(ev);
    const filesRes = await safeCtx.svc.orchestratorQuickAct("open files", { view: "code", workspaceId: ws.id });
    expect(filesRes.handled).toBe(true);
    expect(wbEvents.length).toBeGreaterThan(0);

    // Read reflex executes immediately
    safeCtx.host.screen = async () => "All 42 tests passed.\n> ";
    const readRes = await safeCtx.svc.orchestratorQuickAct("read argy");
    expect(readRes.handled).toBe(true);
    expect(readRes.reply).toContain("42 tests passed");
  });

  it("handles already-settled PTY turn seq without 15s stall, deduplicates waiting notes, and parallelizes independent steps", async () => {
    const repo = gitRepo("exec-repo");
    const ctx = withEngine("claude", { id: "claude", label: "Claude Code", bin: "argy", args: [] }, [
      {
        say: "Starting and checking.",
        steps: [
          { kind: "start", engine: "argy", workspace: "exec-repo", prompt: "Build feature" },
          { kind: "verify", workspace: "exec-repo", prompt: "echo ok", after: true },
        ],
      },
    ]);
    ctx.svc.addWorkspace(repo);
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, mode: "plan" } });
    // Large chainIdleMs (10s) proves waitForChainedPty uses ptyTurnSeq and does NOT stall!
    ctx.svc.orchestrator.chainIdleMs = 10_000;
    ctx.svc.orchestrator.chainSettleMs = 10;
    ctx.svc.orchestrator.verifyRunner = async () => ({ code: 0, output: "ok", timedOut: false });

    const wsSvc = (ctx.svc as unknown as { workspaces: { startEngine: typeof ctx.svc.startEngine } }).workspaces;
    const origStart = wsSvc.startEngine.bind(wsSvc);
    wsSvc.startEngine = async (opts) => {
      const res = await origStart(opts);
      // Simulate PTY finishing working:true -> false BEFORE runSteps reaches the `after: true` step!
      ctx.svc.onPtyActivity(res.ptyId, true);
      ctx.svc.onPtyActivity(res.ptyId, false);
      return res;
    };

    await ctx.svc.orchestratorAsk("build and verify");
    const turn = ctx.svc.orchestratorView().turns.at(-1)!;
    const t0 = Date.now();
    await ctx.svc.orchestratorRun(turn.id);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(ctx.svc.orchestratorView().turns.at(-1)?.steps?.[1].state).toBe("done");

    // Verify MaestroCopies.freeId picks next suffix via single git for-each-ref when branches already exist
    execFileSync("git", ["branch", "vibeforge/demo"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["branch", "vibeforge/demo-2"], { cwd: repo, stdio: "ignore" });
    const ctxCopy = withEngine("claude", { id: "claude", label: "Claude Code", bin: "argy", args: [] }, [
      { say: "Starting.", steps: [{ kind: "start", engine: "argy", workspace: "exec-repo", branch: "demo", prompt: "Work" }] },
    ]);
    ctxCopy.svc.addWorkspace(repo);
    ctxCopy.svc.saveSettings({ orchestrator: { ...ctxCopy.svc.getSettings().orchestrator, mode: "never" } });
    await ctxCopy.svc.orchestratorAsk("work on demo");
    // The automatic turn creates the worktree asynchronously, including on a busy CI host.
    await vi.waitFor(() => {
      expect(ctxCopy.svc.orchestratorView().copies?.some((c) => c.id === "demo-3")).toBe(true);
    }, { timeout: 3000 });
  });
});
