import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { lastReply, sessionLogs } from "../../electron/replies.js";
import { SwarmReader } from "../../electron/swarm.js";
import { claudeProjectDir, codexDayDir, grokSessionsDir } from "../../src/core/replies.js";
import { settleAgent, swarmOwner, type FoundAgent, type SwarmSession } from "../../src/core/service/swarms.js";
import { agyTrace, claudeTrace, codexTrace, grokTrace, kimiTrace, swarmLogFor, taskText, toolStep } from "../../src/core/swarm-logs.js";
import type { SwarmAgent } from "../../src/shared/swarm.js";
import { critter } from "../../src/ui/swarm-critter.js";
import { currentBatch, elapsed, HOLD_MS, MAX_TILES, retractAt, swarmLayout, swarmPlan } from "../../src/ui/swarm-layout.js";

// ZERG MODE. The rows are shaped as each CLI wrote them in a real swarm on 2026-12-14, cut down to
// what is read. Temp folders stand in for the CLIs' own; nothing reads the real ones.

const CWD = "/work/hive";
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-swarm-"));
const iso = (ms: number) => new Date(ms).toISOString();
const steps = (trace: { entries: Array<{ kind: string; verb?: string; text: string; open?: boolean }> }) => trace.entries.map((entry) => `${entry.verb ?? entry.kind}${entry.open ? "…" : ""} ${entry.text}`);

function write(file: string, rows: unknown[] | string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof rows === "string" ? rows : rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

const claudeSays = (at: number, content: unknown[], stop: string | null = "tool_use") => ({ type: "assistant", isSidechain: true, timestamp: iso(at), message: { role: "assistant", model: "claude-opus-5-5", content, stop_reason: stop } });
const claudeHears = (at: number, content: unknown, more: object = {}) => ({ type: "user", isSidechain: true, timestamp: iso(at), message: { role: "user", content }, ...more });

describe("what each CLI's log says of a sub-agent", () => {
  const at = Date.parse("2026-12-14T06:44:00Z");

  it("Claude Code: steps as they go, a blank thought left out, done at its last word", () => {
    const rows = [
      claudeHears(at, `Read ${CWD}/cart.py and check it.`),
      claudeSays(at + 1, [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: `${CWD}/cart.py` } }]),
      claudeHears(at + 2, [{ type: "tool_result", tool_use_id: "t1", content: "…" }]),
      claudeSays(at + 3, [{ type: "thinking", thinking: "" }, { type: "tool_use", id: "t2", name: "Bash", input: { command: `cd ${CWD} && git -C ${CWD} log` } }]),
    ];
    const going = claudeTrace(rows, CWD);
    expect(going).toMatchObject({ state: "working", model: "claude-opus-5-5", task: "Read cart.py and check it." });
    expect(steps(going)).toEqual(["read cart.py", "run… git -C . log"]);
    const done = claudeTrace([...rows, claudeSays(at + 4, [{ type: "text", text: "It is wrong." }], "end_turn")], CWD);
    expect(done.state).toBe("done");
    expect(steps(done)).toEqual(["read cart.py", "run git -C . log", "say It is wrong."]);
  });

  it("Claude Code: one whose last tool hands the report over is done; told more afterwards, it works again", () => {
    const report = [claudeSays(at, [{ type: "tool_use", id: "t1", name: "SubagentReport", input: {} }]), claudeHears(at + 1, [{ type: "tool_result", tool_use_id: "t1" }])];
    expect(claudeTrace(report, CWD).state).toBe("working");
    expect(claudeTrace([report[0], claudeHears(at + 1, [{ type: "tool_result", tool_use_id: "t1" }], { toolEndsTurn: true })], CWD).state).toBe("done");
    // Its note beside the log says so too, until the log goes on after it.
    expect(claudeTrace(report, CWD, at + 500).state).toBe("done");
    expect(claudeTrace([...report, claudeHears(at + 60_000, "One more thing.")], CWD, at + 500).state).toBe("working");
  });

  it("Codex: only its own history, not the parent's copied before it", () => {
    const event = (ordinal: number, payload: object) => ({ ordinal, type: "event_msg", payload });
    const rows = [
      event(3, { type: "item_completed", item: { type: "AgentMessage", id: "p", content: [{ type: "Text", text: "The parent speaking." }] } }),
      event(20, { type: "turn_aborted" }),
      event(23, { type: "thread_settings_applied", thread_settings: { model: "gpt-6.3-astra" } }),
      event(24, { type: "task_started" }),
      event(33, { type: "item_completed", item: { type: "Reasoning", id: "r", summary_text: ["**Planning the check**"], raw_content: [] } }),
      event(35, { type: "item_completed", item: { type: "CommandExecution", id: "c", command: ["/usr/bin/bash", "-c", "cat -- dates.py"], parsed_cmd: [{ type: "read", cmd: "cat -- dates.py", path: "dates.py" }] } }),
      event(36, { type: "item_completed", item: { type: "FileChange", id: "f", changes: { [`${CWD}/dates.py`]: {} } } }),
    ];
    const trace = codexTrace(rows, CWD, 23);
    expect(trace).toMatchObject({ state: "working", model: "gpt-6.3-astra" });
    expect(steps(trace)).toEqual(["think Planning the check", "read dates.py", "edit dates.py"]);
    expect(codexTrace([...rows, event(44, { type: "task_complete" })], CWD, 23).state).toBe("done");
  });

  it("Grok Build: words that came in pieces are one entry, and a tool is open until it answers", () => {
    const update = (value: object) => ({ method: "session/update", params: { update: value } });
    const rows = [
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "The file " } }),
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "is one line." } }),
      update({ sessionUpdate: "tool_call", toolCallId: "g1", title: "grep", rawInput: { path: CWD, pattern: "def total" } }),
    ];
    expect(steps(grokTrace(rows, CWD))).toEqual(["think The file is one line.", "search… def total"]);
    expect(grokTrace(rows, CWD).state).toBeNull();
    expect(grokTrace([...rows, update({ sessionUpdate: "turn_completed" })], CWD).state).toBe("done");
  });

  it("Kimi Code: thoughts, tools and how its turn ended", () => {
    const loop = (event: object) => ({ type: "context.append_loop_event", event });
    const rows = [
      { type: "profile.bind", modelAlias: "kimi-code/k3.1-pro" },
      { type: "turn.prompt", input: [{ type: "text", text: `<git-context>\nWorking directory: ${CWD}\n</git-context>\nRead ${CWD}/cart.py.` }] },
      loop({ type: "content.part", part: { type: "think", think: "Only cart.py." } }),
      loop({ type: "tool.call", toolCallId: "k1", name: "Read", args: { path: `${CWD}/cart.py` } }),
    ];
    expect(kimiTrace(rows, CWD)).toMatchObject({ state: "working", model: "k3.1-pro", task: "Read cart.py." });
    expect(steps(kimiTrace(rows, CWD))).toEqual(["think Only cart.py.", "read… cart.py"]);
    expect(kimiTrace([...rows, { type: "turn.ended", reason: "completed" }], CWD).state).toBe("done");
    expect(kimiTrace([...rows, { type: "turn.ended", reason: "cancelled" }], CWD).state).toBe("stopped");
  });

  it("Antigravity: its report is its answer, and it is done there even without a closing line", () => {
    const plan = (step: number, more: object) => ({ step_index: step, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", ...more });
    const rows = [
      { step_index: 0, type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] sender=p priority=HIGH content=Read `text.py`.\n</SYSTEM_MESSAGE>" },
      plan(1, { tool_calls: [{ name: "read_file", args: { Path: `${CWD}/text.py` } }] }),
    ];
    expect(agyTrace(rows, CWD)).toMatchObject({ state: "working", task: "Read `text.py`." });
    expect(steps(agyTrace(rows, CWD))).toEqual(["read… text.py"]);
    const reported = [...rows, { step_index: 2, type: "GENERIC" }, plan(3, { thinking: "Edge hyphens.", tool_calls: [{ name: "send_message", args: { Message: "It mishandles tabs." } }] }), { step_index: 4, type: "GENERIC" }];
    expect(agyTrace(reported, CWD).state).toBe("done");
    expect(steps(agyTrace([...reported, plan(5, { content: "Report sent to parent." })], CWD))).toEqual(["read text.py", "think Edge hyphens.", "say It mishandles tabs."]);
  });

  it("names a tool by what it did, and keeps paths short without cutting into others", () => {
    expect(toolStep("StrReplaceFile", { path: `${CWD}/a.ts` }, CWD)).toEqual({ verb: "edit", text: "a.ts" });
    expect(toolStep("run_terminal_command", { command: `ls ${CWD}-old ${CWD}` }, CWD)).toEqual({ verb: "run", text: `ls ${CWD}-old .` });
    expect(toolStep("WebSearch", { query: "century years" }, CWD)).toEqual({ verb: "web", text: "century years" });
    expect(toolStep("TodoWrite2", {}, CWD).text).toBe("TodoWrite2");
    expect(toolStep("Ponder", { description: "the void" }, CWD)).toEqual({ verb: "tool", text: "Ponder · the void" });
    expect(taskText("   ")).toBeNull();
  });

  it("knows which CLIs can be read", () => {
    expect(["claude", "codex", "grok", "kimi", "agy", "opencode", "copilot", "crush"].map((id) => swarmLogFor(id, id))).toEqual(["claude", "codex", "grok", "kimi", "agy", "opencode", null, null]);
  });
});

describe("finding a swarm on disk", () => {
  const since = () => Date.now() - 5000;

  it("Claude Code: the sub-agents beside a session, read again as they grow", async () => {
    const home = temp();
    const project = claudeProjectDir(home, CWD);
    write(path.join(project, "s1-session.jsonl"), [claudeHears(Date.now(), "Go")]);
    const log = path.join(project, "s1-session", "subagents", "agent-a1.jsonl");
    write(log, [claudeHears(Date.now(), "Check the cart.")]);
    write(path.join(project, "s1-session", "subagents", "agent-a1.meta.json"), JSON.stringify({ agentType: "Explore", description: "cart check" }));
    write(path.join(project, "s1-session", "subagents", "workflows", "wf_1", "agent-w1.jsonl"), [claudeHears(Date.now(), "Work the flow.")]);
    const reader = new SwarmReader(home);
    const [found] = await reader.read({ kind: "claude", cwd: CWD, since: since() });
    expect(found.root).toBe("s1-session");
    expect(found.agents.map((agent) => [agent.name, agent.role, agent.state]).sort()).toEqual([["Work the flow.", null, "working"], ["cart check", "Explore", "working"]]);
    fs.appendFileSync(log, `${JSON.stringify(claudeSays(Date.now(), [{ type: "text", text: "Fine." }], "end_turn"))}\n`);
    const again = (await reader.read({ kind: "claude", cwd: CWD, since: since() }))[0].agents.find((agent) => agent.id === "a1");
    expect(again).toMatchObject({ state: "done", entries: [{ kind: "say", text: "Fine." }] });
    // Those from before the terminal started are another sitting's.
    expect(await reader.read({ kind: "claude", cwd: CWD, since: Date.now() + 60_000 })).toEqual([]);
  });

  it("Codex and Grok Build: sub-agents found by their parent, and never taken for the session itself", async () => {
    const home = temp();
    const day = codexDayDir(home, new Date());
    const [parent, child] = ["01a2734b-b890-7073-b52d-6e8b10581968", "01a2734b-d0ca-7332-8092-df071d58728b"];
    const meta = (id: string, more: object) => ({ ordinal: 0, type: "session_meta", payload: { id, session_id: parent, cwd: CWD, ...more } });
    const main = path.join(day, `rollout-2026-12-14T14-44-32-${parent}.jsonl`);
    const prompt = { type: "event_msg", timestamp: iso(Date.now()), payload: { type: "user_message", message: "Swarm it" } };
    write(main, [meta(parent, { source: "cli", thread_source: "user" }), prompt]);
    write(path.join(day, `rollout-2026-12-14T14-44-38-${child}.jsonl`), [
      meta(child, { parent_thread_id: parent, thread_source: "subagent", subagent_history_start_ordinal: 2, source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: "/root/cart", agent_nickname: "Raman" } } } }),
      { ordinal: 1, ...prompt },
      { ordinal: 2, type: "event_msg", timestamp: iso(Date.now()), payload: { type: "task_complete", last_agent_message: "The child's own report." } },
    ]);
    const reader = new SwarmReader(home);
    const codex = await reader.read({ kind: "codex", cwd: CWD, since: since() });
    expect(codex.map((found) => [found.root, found.agents.map((agent) => [agent.name, agent.role, agent.state])])).toEqual([[parent, [["cart", "Raman", "done"]]]]);
    expect(await reader.read({ kind: "codex", cwd: "/work/elsewhere", since: since() })).toEqual([]);
    expect((await sessionLogs({ kind: "codex", home, cwd: CWD, since: since() })).map((log) => log.file)).toEqual([main]);
    // With the parent's prompt copied into it, its report was read out as the parent's answer.
    expect(await lastReply({ kind: "codex", home, cwd: CWD, since: since() })).toBeNull();

    // Codex's other way: a thread of its own for each task, which only its parent's log ties to it.
    const task = "01a2737c-ce69-7c41-bcd4-02bbb0894090";
    write(path.join(day, `rollout-2026-12-14T15-38-08-${task}.jsonl`), [
      { ordinal: 0, type: "session_meta", payload: { id: task, session_id: task, cwd: CWD, source: "cli", thread_source: "user" } },
      { ordinal: 1, type: "event_msg", payload: { type: "item_completed", item: { type: "FunctionCallOutput", id: "f", name: "create_thread", namespace: "codex_tui", output: `<codex_delegation>\n  <source_thread_id>${parent}</source_thread_id>` } } },
    ]);
    fs.appendFileSync(main, `${JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "McpToolCall", id: "m", server: "codex_tui", tool: "create_thread", arguments: { title: "Slug Check", prompt: `Read ${CWD}/text.py.` }, result: { content: [{ type: "text", text: JSON.stringify({ threadId: task }) }] } } } })}\n`);
    const both = await reader.read({ kind: "codex", cwd: CWD, since: since() });
    expect(both.map((found) => [found.root, found.agents.map((agent) => [agent.name, agent.task, agent.state]).sort()])).toEqual([[parent, [["Slug Check", "Read text.py.", "working"], ["cart", null, "done"]]]]);
    expect((await sessionLogs({ kind: "codex", home, cwd: CWD, since: since() })).map((log) => log.file)).toEqual([main]);

    const sessions = grokSessionsDir(home, CWD);
    write(path.join(sessions, "grok-parent", "events.jsonl"), [{ type: "turn_started", ts: iso(Date.now()) }]);
    write(path.join(sessions, "grok-child", "events.jsonl"), [{ type: "turn_started", ts: iso(Date.now()) }]);
    write(path.join(sessions, "grok-child", "updates.jsonl"), [{ params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "Hm." } } } }]);
    write(path.join(sessions, "grok-parent", "subagents", "grok-child", "meta.json"), JSON.stringify({ child_session_id: "grok-child", child_cwd: CWD, description: "Cart Check", subagent_type: "general-purpose", prompt: `Read ${CWD}/cart.py`, status: "cancelled", started_at: iso(Date.now()), completed_at: iso(Date.now()) }));
    const grok = await reader.read({ kind: "grok", cwd: CWD, since: since() });
    expect(grok).toMatchObject([{ root: "grok-parent", agents: [{ name: "Cart Check", role: null, state: "stopped", task: "Read cart.py", entries: [{ text: "Hm." }] }] }]);
    expect((await sessionLogs({ kind: "grok", home, cwd: CWD, since: since() })).map((log) => path.basename(path.dirname(log.file)))).toEqual(["grok-parent"]);
  });

  it("Kimi Code: each named as its parent launched it, one prompt over many things by the thing", async () => {
    const home = temp();
    const session = path.join(home, ".kimi-code", "sessions", "wd_hive", "session_1");
    const call = (name: string, args: object) => ({ type: "context.append_loop_event", event: { type: "tool.call", toolCallId: name, name, args } });
    write(path.join(session, "state.json"), JSON.stringify({ cwd: CWD, workDir: CWD }));
    write(path.join(session, "agents", "main", "wire.jsonl"), [call("Agent", { description: "Cart audit", prompt: "Read cart.py." }), call("AgentSwarm", { description: "Review", prompt_template: "Review {{item}} now.", items: ["src/a.ts", "src/b.ts"] })]);
    for (const [index, prompt] of ["Read cart.py.", "Review src/a.ts now.", "Review src/b.ts now."].entries()) write(path.join(session, "agents", `agent-${index}`, "wire.jsonl"), [{ type: "turn.prompt", input: [{ type: "text", text: prompt }] }]);
    const [found] = await new SwarmReader(home).read({ kind: "kimi", cwd: CWD, since: since() });
    expect(found.agents.map((agent) => agent.name).sort()).toEqual(["Cart audit", "src/a.ts", "src/b.ts"]);
  });

  it("Antigravity: one's own sub-agents go with the conversation the person is in", async () => {
    const home = temp();
    const brain = path.join(home, ".gemini", "antigravity-cli", "brain");
    const note = (parent: string, child: string, role: string, cwd = CWD) => write(path.join(brain, parent, ".system_generated", "subagents", `${child}.json`), JSON.stringify({ conversationId: child, subagentDescriptor: { typeName: "research", role }, state: "SUBAGENT_STATE_ALIVE", workspaceUris: [`file://${encodeURI(cwd)}`] }));
    note("top", "kid", "Cart Reviewer");
    note("kid", "grandkid", "Line Reader");
    note("other", "stranger", "Elsewhere", "/work/else where");
    const found = (await new SwarmReader(home).read({ kind: "agy", cwd: CWD, since: since() })).filter((swarm) => swarm.agents.length);
    expect(found.map((swarm) => [swarm.root, swarm.agents.map((agent) => agent.name).sort()])).toEqual([["top", ["Cart Reviewer", "Line Reader"]]]);
  });

  it("OpenCode: child sessions in its database", async () => {
    const home = temp();
    vi.stubEnv("XDG_DATA_HOME", "");
    const file = path.join(home, ".local", "share", "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE session_v2 (id TEXT, parent_id TEXT, title TEXT, agent TEXT, model TEXT, directory TEXT, time_created INT, time_updated INT, time_busy INT, time_idle INT, idle_outcome TEXT);
      CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INT, type TEXT, time_created INT, time_updated INT, data TEXT);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INT, data TEXT);`);
    const now = Date.now();
    const session = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)");
    session.run("ses_top", null, "Swarm", "build", CWD, now, now, now, null, null);
    session.run("ses_a", "ses_top", "cart-check", "general", CWD, now, now, now, now + 10, "succeeded");
    session.run("ses_b", "ses_top", "slug-check", "explore", CWD, now + 1, now, now + 1, null, null);
    db.prepare("INSERT INTO session_message VALUES ('m1', 'ses_b', 'user', 1, ?)").run(JSON.stringify({ text: "You are a subagent spawned by another session.\nRead text.py." }));
    db.prepare("INSERT INTO session_part VALUES ('m2', 'ses_b', 0, 'tool', ?, ?, ?)").run(now, now, JSON.stringify({ type: "tool", id: "c1", name: "read", state: { status: "running", input: { path: `${CWD}/text.py` } } }));
    db.close();
    const found = await new SwarmReader(home).read({ kind: "opencode", cwd: CWD, since: since() });
    vi.unstubAllEnvs();
    expect(found).toMatchObject([{ root: "ses_top", agents: [{ name: "cart-check", role: null, state: "done" }, { name: "slug-check", role: "explore", task: "Read text.py.", state: "working", entries: [{ verb: "read", text: "text.py", open: true }] }] }]);
  });
});

const agent = (id: string, startedAt: number, endedAt: number | null = null): SwarmAgent => ({ id, name: id, role: null, task: null, model: null, state: endedAt === null ? "working" : "done", startedAt, endedAt, entries: [] });

describe("whose pane a swarm belongs to", () => {
  const found = (root: string) => ({ root, agents: [{ ...agent("a", 10_000), touchedAt: 10_000 }] });
  const session = (ptyId: string, more: Partial<SwarmSession> = {}): SwarmSession => ({ ptyId, kind: "claude", cwd: CWD, startedMs: 0, active: true, sessionId: null, ...more });

  it("goes by the session a terminal is known to be in, else by the only one at work", () => {
    expect(swarmOwner(found("s2"), [session("p1", { sessionId: "s1" }), session("p2", { sessionId: "s2", active: false })])).toBe("p2");
    expect(swarmOwner(found("s9"), [session("p1", { active: false }), session("p2")])).toBe("p2");
    // Its CLI moved to a new session with /clear, and nobody else could have started these.
    expect(swarmOwner(found("s9"), [session("p1", { sessionId: "s1" })])).toBe("p1");
  });

  it("doesn't guess between two at work, or take what a CLI outside VibeForge started", () => {
    expect(swarmOwner(found("s9"), [session("p1"), session("p2")])).toBeNull();
    expect(swarmOwner(found("s9"), [session("p1", { active: false })])).toBeNull();
    expect(swarmOwner(found("s9"), [session("p1", { startedMs: 60_000 })])).toBeNull();
  });

  it("calls one that went silent with its CLI quiet stopped, and leaves a long tool alone while it works", () => {
    const lost: FoundAgent = { ...agent("a", 0), touchedAt: 1000 };
    expect(settleAgent(lost, true, 600_000).state).toBe("working");
    expect(settleAgent(lost, false, 30_000).state).toBe("working");
    expect(settleAgent(lost, false, 600_000)).toMatchObject({ state: "stopped", endedAt: 1000 });
    expect(settleAgent(lost, true, 2000)).not.toHaveProperty("touchedAt");
  });
});

describe("where the panels go", () => {
  it("keeps the terminal top left and everything inside, apart and readable, at any size", () => {
    for (const [width, height] of [[1600, 950], [1100, 820], [740, 800], [690, 400], [460, 820]]) {
      for (let count = 1; count <= MAX_TILES; count += 1) {
        const layout = swarmLayout(width, height, count);
        if (!layout) continue;
        const what = `${count} in ${width}×${height}`;
        expect(layout.tiles, what).toHaveLength(count);
        expect([layout.main.x, layout.main.y], what).toEqual([0, 0]);
        const boxes = [layout.main, ...layout.tiles];
        for (const [index, box] of boxes.entries()) {
          expect(box.x + box.w <= width + 0.5 && box.y + box.h <= height + 0.5, what).toBe(true);
          for (const other of boxes.slice(index + 1)) expect(box.x + box.w <= other.x + 0.01 || other.x + other.w <= box.x + 0.01 || box.y + box.h <= other.y + 0.01 || other.y + other.h <= box.y + 0.01, what).toBe(true);
        }
      }
    }
  });

  it("spreads both down the right and along the bottom on a normal pane", () => {
    for (const count of [2, 3, 4, 5, 6, 8]) {
      const { main, tiles } = swarmLayout(1400, 850, count)!;
      expect(tiles.some((tile) => tile.x >= main.w) && tiles.some((tile) => tile.y >= main.h), `${count}`).toBe(true);
    }
  });

  it("lists who doesn't fit, those at work first in line for a panel, and gives up on a sliver", () => {
    const crowd = Array.from({ length: 30 }, (_, n) => agent(`a${n}`, n, n < 25 ? 100 + n : null));
    const plan = swarmPlan(crowd, 1400, 850)!;
    expect(plan.tiles).toHaveLength(plan.shown.length + 1);
    expect(plan.shown.length + plan.rest.length).toBe(30);
    expect(plan.rest.every((item) => item.state === "done")).toBe(true);
    expect(swarmPlan(crowd, 320, 200)).toBeNull();
  });
});

describe("when they come and go", () => {
  it("shows the swarm in progress, not one from before it", () => {
    const first = [agent("a", 0, 1000), agent("b", 500, 2000)];
    expect(currentBatch(first)).toHaveLength(2);
    expect(currentBatch([...first, agent("c", 2000 + HOLD_MS + 1)]).map((item) => item.id)).toEqual(["c"]);
    expect(currentBatch([agent("a", 0), agent("b", 900_000)]).map((item) => item.id)).toEqual(["a", "b"]);
    expect(retractAt(first)).toBe(2000 + HOLD_MS);
    expect(retractAt([...first, agent("c", 600)])).toBeNull();
  });

  it("tells time, and grows the same creature from the same seed", () => {
    expect([elapsed(8400), elapsed(125_000), elapsed(4_320_000)]).toEqual(["8s", "2m 05s", "1h 12m"]);
    expect(critter("cart")).toEqual(critter("cart"));
    expect(critter("cart")[0]).not.toEqual(critter("slug")[0]);
    const { cells, width } = critter("cart")[0];
    const has = new Set(cells.map((cell) => `${cell.x}.${cell.y}`));
    expect(cells.every((cell) => has.has(`${width - 1 - cell.x}.${cell.y}`))).toBe(true);
  });
});
