import path from "node:path";
import type { SwarmAgentState, SwarmEntry, SwarmVerb } from "../shared/swarm.js";
import { replyLogFor, type LogRow } from "./replies.js";

// What a sub-agent is doing, read from the log its CLI keeps of it. Every CLI writes one while the
// sub-agent works (checked with real swarms in each, 2026-12-14):
//   Claude Code   <session>/subagents/agent-<id>.jsonl, with a .meta.json beside it
//   Codex         a rollout of its own whose session_meta names the parent thread
//   Grok Build    <session>/subagents/<child>/meta.json, and a session folder of its own
//   Kimi Code     <session>/agents/agent-<n>/wire.jsonl
//   Antigravity   <conversation>/.system_generated/subagents/<child>.json, and a transcript of its own
//   OpenCode      a session in its database with a parent_id
// How much of the reasoning is in there is up to each company: Grok, Antigravity, Kimi and OpenCode
// write it, Claude Code mostly leaves it blank and Codex writes a headline now and then.
// Pure; electron/swarm.ts finds the files.

export type SwarmLog = "claude" | "codex" | "grok" | "kimi" | "agy" | "opencode";

/** The log a CLI keeps of its sub-agents, or null for one VibeForge can't read them from. */
export function swarmLogFor(engineId: string, bin: string): SwarmLog | null {
  if (/\b(?:agy|antigravity)\b/i.test(`${engineId} ${path.basename(bin)}`)) return "agy";
  const kind = replyLogFor(engineId, bin);
  return kind === "copilot" ? null : kind;
}

/** What a log says of one sub-agent. `state` is null when only the CLI's own record of it can tell. */
export interface Trace {
  entries: SwarmEntry[];
  state: SwarmAgentState | null;
  model: string | null;
  task: string | null;
}

const MAX_ENTRIES = 24;
const MAX_TEXT = 900;
const MAX_TARGET = 160;

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {});
const list = (value: unknown): Obj[] => (Array.isArray(value) ? value.map(obj) : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

function clip(text: string, max: number): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max).trimEnd()}…` : clean;
}

/** A task in one paragraph, without the context blocks some CLIs put before it. */
export function taskText(prompt: string, cwd = ""): string | null {
  const bare = prompt.replace(/<(git-context|system-reminder|environment)>[\s\S]*?<\/\1>/g, " ").replace(/\s+/g, " ");
  return clip(cwd && cwd !== "/" ? bare.replaceAll(`${cwd}/`, "") : bare, 400) || null;
}

// ------------------------------------------------------------------ tools

const VERBS: Array<[SwarmVerb, RegExp]> = [
  ["web", /web|fetch|browser|url/],
  ["edit", /write|edit|replace|patch|create_?file/],
  ["search", /grep|glob|search|find|list_?dir|codebase|^ls$/],
  ["read", /read|view|open_?file/],
  ["run", /bash|shell|command|terminal|exec/],
];

/** Where each CLI's tools keep what they were used on, most telling first. */
const TARGETS = ["command", "CommandLine", "cmd", "file_path", "target_file", "filePath", "AbsolutePath", "TargetFile", "Path", "path", "pattern", "Pattern", "Query", "query", "url", "Url", "description", "target_directory", "DirectoryPath"];
const SEARCH_TARGETS = ["pattern", "Pattern", "Query", "query", "glob_pattern"];

/** A path inside the agent's folder, as it would be typed there; any other text unchanged. */
function inFolder(text: string, cwd: string): string {
  if (!cwd || !text.startsWith(cwd)) return text;
  return text === cwd ? "." : text.startsWith(`${cwd}/`) ? text.slice(cwd.length + 1) : text;
}

/** A command as it would read typed in the agent's folder: no "cd" into it, and no full paths into it. */
function commandIn(text: string, cwd: string): string {
  if (!cwd || cwd === "/") return text;
  const near = text.replaceAll(`${cwd}/`, "").split(cwd).reduce((before, after) => (/^[\w.-]/.test(after) ? `${before}${cwd}${after}` : `${before}.${after}`));
  return near.replace(/^cd\s+(?:"\."|'\.'|\.)\s*(?:&&|;)\s*/, "");
}

/** A tool call in two words: what it did, and to what. */
export function toolStep(name: string, input: unknown, cwd: string): { verb: SwarmVerb; text: string } {
  const args = obj(input);
  const bare = name.toLowerCase();
  const verb = VERBS.find(([, pattern]) => pattern.test(bare))?.[0] ?? "tool";
  const keys = verb === "search" ? [...SEARCH_TARGETS, ...TARGETS] : TARGETS;
  const key = keys.find((item) => str(args[item]).trim());
  const given = key ? str(args[key]).trim() : "";
  const target = verb === "run" ? commandIn(given, cwd) : inFolder(given, cwd);
  const line = target.split("\n").find((item) => item.trim()) ?? "";
  if (verb === "tool") return { verb, text: clip(line ? `${name} · ${line}` : name, MAX_TARGET) };
  return { verb, text: clip(line || name, MAX_TARGET) };
}

// ------------------------------------------------------------------ a feed, as it is read

class Feed {
  private readonly entries: SwarmEntry[] = [];
  private readonly tools = new Map<string, SwarmEntry>();
  private count = 0;

  words(kind: "think" | "say", text: string, joined = false): void {
    const last = this.entries.at(-1);
    // A CLI that writes its words as they stream: the pieces are one entry, spaces and all.
    if (joined && last?.kind === kind) {
      if (last.text.length > MAX_TEXT) return;
      const gap = /[.!?`:*)]$/.test(last.text) && /^[A-Z*`#-]/.test(text) ? "\n" : "";
      last.text += gap + text;
      return;
    }
    if (text.trim()) this.push({ id: `${this.count++}`, kind, text: text.trimStart() });
  }

  tool(id: string, name: string, input: unknown, cwd: string, open = true): void {
    const step = toolStep(name, input, cwd);
    const known = id ? this.tools.get(id) : undefined;
    if (known) {
      Object.assign(known, step);
      return;
    }
    const entry: SwarmEntry = { id: `${this.count++}`, kind: "do", ...step, ...(open ? { open: true } : {}) };
    if (id) this.tools.set(id, entry);
    this.push(entry);
  }

  answered(id: string): void {
    const entry = this.tools.get(id);
    if (entry) delete entry.open;
  }

  answeredAll(): void {
    for (const entry of this.entries) delete entry.open;
  }

  private push(entry: SwarmEntry): void {
    this.entries.push(entry);
  }

  done(state: SwarmAgentState | null, rest: { model?: string | null; task?: string | null } = {}): Trace {
    if (state && state !== "working") this.answeredAll();
    const entries = this.entries.slice(-MAX_ENTRIES).map((entry) => (entry.kind === "do" ? entry : { ...entry, text: clip(entry.text, MAX_TEXT) }));
    return { entries, state, model: rest.model ?? null, task: rest.task ?? null };
  }
}

// ------------------------------------------------------------------ each CLI

/** `finishedAt`: when the meta file beside the log said "finished" (its mtime), or null. */
export function claudeTrace(rows: readonly LogRow[], cwd: string, finishedAt: number | null = null): Trace {
  const feed = new Feed();
  let model: string | null = null;
  let task: string | null = null;
  let ended = false;
  let last = 0;
  for (const row of rows) {
    if (row.type !== "user" && row.type !== "assistant") continue;
    const message = obj(row.message);
    last = Date.parse(str(row.timestamp)) || last;
    if (row.type === "user") {
      const said = typeof message.content === "string" ? message.content : list(message.content).map((block) => (block.type === "text" ? str(block.text) : "")).join("\n");
      for (const block of list(message.content)) if (block.type === "tool_result") feed.answered(str(block.tool_use_id));
      if (said.trim() && !row.isMeta) task ??= taskText(said, cwd);
      // A last tool that hands the report over ends the turn itself; anything else goes on.
      ended = row.toolEndsTurn === true;
      continue;
    }
    if (str(message.model) && message.model !== "<synthetic>") model = str(message.model);
    for (const block of list(message.content)) {
      if (block.type === "thinking") feed.words("think", str(block.thinking));
      else if (block.type === "text") feed.words("say", str(block.text));
      else if (block.type === "tool_use") feed.tool(str(block.id), str(block.name), block.input, cwd);
    }
    ended = message.stop_reason === "end_turn";
  }
  // Told something new after it had finished, it works again: then its log is newer than the note.
  if (finishedAt !== null && finishedAt >= last - 2000) ended = true;
  return feed.done(ended ? "done" : "working", { model, task });
}

/** `from`: the ordinal its own history starts at; the rows before are its parent's, copied in. */
export function codexTrace(rows: readonly LogRow[], cwd: string, from = 0): Trace {
  const feed = new Feed();
  let state: SwarmAgentState = "working";
  let model: string | null = null;
  for (const row of rows) {
    if (typeof row.ordinal === "number" && row.ordinal < from) continue;
    const payload = obj(row.payload);
    if (row.type === "turn_context" && str(payload.model)) model = str(payload.model);
    if (row.type !== "event_msg") continue;
    if (payload.type === "thread_settings_applied") model = str(obj(payload.thread_settings).model) || model;
    else if (payload.type === "task_started") state = "working";
    else if (payload.type === "task_complete") state = "done";
    else if (payload.type === "turn_aborted") state = "stopped";
    else if (payload.type === "agent_message") feed.words("say", str(payload.message));
    else if (payload.type === "agent_reasoning") feed.words("think", str(payload.text));
    else if (payload.type === "item_completed") {
      const item = obj(payload.item);
      const id = str(item.id);
      if (item.type === "AgentMessage") feed.words("say", list(item.content).map((part) => str(part.text)).join("\n"));
      else if (item.type === "Reasoning") {
        const parts = [item.raw_content, item.summary_text].find((value) => Array.isArray(value) && value.length);
        feed.words("think", (Array.isArray(parts) ? parts : []).filter((part) => typeof part === "string").join("\n").replace(/^\*\*(.+)\*\*$/gm, "$1"));
      } else if (item.type === "CommandExecution") {
        const parsed = list(item.parsed_cmd)[0] ?? {};
        const command = Array.isArray(item.command) ? str(item.command.at(-1)) : str(item.command);
        if (parsed.type === "read") feed.tool(id, "read", { path: str(parsed.path) || str(parsed.name) || command }, cwd, false);
        else if (parsed.type === "search") feed.tool(id, "search", { pattern: str(parsed.query) || str(parsed.cmd) || command }, cwd, false);
        else feed.tool(id, "exec", { command: str(parsed.cmd) || command }, cwd, false);
      } else if (item.type === "FileChange") {
        for (const file of Object.keys(obj(item.changes))) feed.tool(`${id}:${file}`, "edit", { path: file }, cwd, false);
      } else if (item.type === "WebSearch" || (item.type === "Extension" && str(item.kind).startsWith("web"))) feed.tool(id, "web_search", { query: str(item.query) }, cwd, false);
      else if (item.type === "McpToolCall") feed.tool(id, [str(item.server), str(item.tool)].filter(Boolean).join(" ") || "mcp", {}, cwd, false);
    }
  }
  return feed.done(state, { model });
}

/** Its turn's end is in its log; that it was cancelled or failed only in its parent's meta.json. */
export function grokTrace(rows: readonly LogRow[], cwd: string): Trace {
  const feed = new Feed();
  let state: SwarmAgentState | null = null;
  for (const row of rows) {
    const update = obj(obj(row.params).update);
    const kind = update.sessionUpdate;
    const id = str(update.toolCallId);
    if (kind === "agent_thought_chunk") feed.words("think", str(obj(update.content).text), true);
    else if (kind === "agent_message_chunk") feed.words("say", str(obj(update.content).text), true);
    else if (kind === "tool_call") feed.tool(id, str(update.title) || "tool", update.rawInput, cwd);
    else if (kind === "tool_call_update" && (update.status === "completed" || update.status === "failed")) feed.answered(id);
    if (kind === "turn_completed") state = "done";
    else if (kind === "user_message_chunk" || kind === "tool_call") state = null;
  }
  return feed.done(state);
}

export function kimiTrace(rows: readonly LogRow[], cwd: string): Trace {
  const feed = new Feed();
  let state: SwarmAgentState = "working";
  let model: string | null = null;
  let task: string | null = null;
  for (const row of rows) {
    if (row.type === "profile.bind") model = str(row.modelAlias).split("/").at(-1) || null;
    else if (row.type === "turn.prompt") {
      task ??= taskText(list(row.input).map((part) => str(part.text)).join("\n"), cwd);
      state = "working";
    } else if (row.type === "turn.ended") state = row.reason === "completed" ? "done" : row.reason === "failed" || row.reason === "error" ? "failed" : "stopped";
    else if (row.type === "context.append_loop_event") {
      const event = obj(row.event);
      const part = obj(event.part);
      if (event.type === "content.part" && part.type === "think") feed.words("think", str(part.think));
      else if (event.type === "content.part" && part.type === "text") feed.words("say", str(part.text));
      else if (event.type === "tool.call") feed.tool(str(event.toolCallId), str(event.name), event.args, cwd);
      else if (event.type === "tool.result") feed.answered(str(event.toolCallId));
    }
  }
  return feed.done(state, { model, task });
}

export function agyTrace(rows: readonly LogRow[], cwd: string): Trace {
  const feed = new Feed();
  let state: SwarmAgentState = "working";
  let model: string | null = null;
  let task: string | null = null;
  let reported = false;
  for (const row of rows) {
    if (row.type === "PLANNER_RESPONSE") {
      feed.answeredAll();
      model = str(row.model) || model;
      feed.words("think", str(row.thinking));
      const calls = list(row.tool_calls);
      for (const [index, call] of calls.entries()) {
        const args = obj(call.args);
        // The report to its parent, which is the answer itself.
        if (call.name === "send_message") {
          feed.words("say", str(args.Message));
          reported = true;
        } else feed.tool(`${String(row.step_index)}:${index}`, str(call.name), args, cwd);
      }
      // "Report sent to the parent" after it would only push the report itself out of sight.
      if (!reported) feed.words("say", str(row.content));
      // The report to its parent can be the last thing it writes: some add a closing line, some stop there.
      state = calls.some((call) => call.name !== "send_message") ? "working" : "done";
    } else if (row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") {
      task ??= taskText(str(row.content).replace(/^[\s\S]*?\bcontent=/, "").replace(/<\/?[A-Z_]+>/g, " "), cwd);
      reported = false;
      state = "working";
    } else feed.answeredAll();
  }
  return feed.done(state, { model, task });
}

/** OpenCode keeps its log in a database: `rows` are its parts in order, each with its own `type`. */
export function opencodeTrace(rows: readonly LogRow[], cwd: string): Trace {
  const feed = new Feed();
  for (const row of rows) {
    if (row.type === "reasoning") feed.words("think", str(row.text));
    else if (row.type === "text") feed.words("say", str(row.text));
    else if (row.type === "tool") {
      const state = obj(row.state);
      feed.tool(str(row.id) || str(row.callID), str(row.name) || str(row.tool), state.input, cwd, state.status === "running" || state.status === "pending" || state.status === "streaming");
    }
  }
  return feed.done(null);
}

// ------------------------------------------------------------------ who a sub-agent is

/** A Codex rollout's first line, when it is a sub-agent's: who started it, and what it is called. */
export interface CodexThread {
  id: string;
  /** The session the person started; a sub-agent's own sub-agents share it. */
  root: string;
  cwd: string;
  child: { name: string; nickname: string | null; from: number } | null;
}

export function codexThread(row: LogRow | undefined): CodexThread | null {
  if (row?.type !== "session_meta") return null;
  const meta = obj(row.payload);
  const id = str(meta.id);
  if (!id) return null;
  const source = obj(meta.source);
  const spawn = obj(obj(source.subagent).thread_spawn);
  const isChild = "subagent" in source || meta.thread_source === "subagent";
  const nickname = str(spawn.agent_nickname) || str(meta.agent_nickname) || null;
  // "/root/cart" for the task the parent named "cart".
  const named = (str(spawn.agent_path) || str(meta.agent_path)).split("/").at(-1);
  return {
    id,
    root: str(meta.session_id) || str(spawn.parent_thread_id) || str(meta.parent_thread_id) || id,
    cwd: str(meta.cwd),
    child: isChild ? { name: named || nickname || "agent", nickname: named ? nickname : null, from: typeof meta.subagent_history_start_ordinal === "number" ? meta.subagent_history_start_ordinal : 0 } : null,
  };
}

/**
 * Codex in its own window can also swarm with separate threads, which say nothing of it in their
 * first line. The one that started them keeps each one's id, title and prompt.
 */
export function codexTasks(rows: readonly LogRow[]): Array<{ id: string; name: string; prompt: string }> {
  const tasks: Array<{ id: string; name: string; prompt: string }> = [];
  for (const row of rows) {
    const item = obj(obj(row.payload).item);
    if (row.type !== "event_msg" || item.type !== "McpToolCall" || item.tool !== "create_thread") continue;
    const id = /"threadId"\s*:\s*"([\w-]{8,})"/.exec(list(obj(item.result).content).map((part) => str(part.text)).join("\n"))?.[1];
    const args = obj(item.arguments);
    if (id) tasks.push({ id, name: str(args.title) || clip(str(args.prompt).split("\n")[0], 48) || "agent", prompt: str(args.prompt) });
  }
  return tasks;
}

/** Whether the start of a Codex log is one of those threads': its first message names the thread that sent it. */
export function codexDelegated(head: string): boolean {
  return /"name":\s*"create_thread"[^\n]{0,600}<source_thread_id>/.test(head);
}

/** What a Kimi Code session's main log says it launched: the words for each prompt. */
export function kimiNames(rows: readonly LogRow[]): Array<{ name: string; prompt: string }> {
  const named: Array<{ name: string; prompt: string }> = [];
  for (const row of rows) {
    const event = obj(row.event);
    if (row.type !== "context.append_loop_event" || event.type !== "tool.call") continue;
    const args = obj(event.args);
    if (event.name === "Agent" && str(args.prompt)) named.push({ name: str(args.description) || "agent", prompt: str(args.prompt) });
    // One prompt over many things: each agent is named for its own.
    if (event.name === "AgentSwarm" && Array.isArray(args.items)) {
      for (const item of args.items) if (typeof item === "string") named.push({ name: clip(item.split("\n")[0], 60), prompt: str(args.prompt_template).replaceAll("{{item}}", item) });
    }
  }
  return named;
}

/** The prompt a Kimi Code sub-agent was started with, whole. */
export function kimiPrompt(rows: readonly LogRow[]): string {
  const prompt = rows.find((row) => row.type === "turn.prompt");
  return list(prompt?.input).map((part) => str(part.text)).join("\n");
}

const PLAIN_ROLES = /^(?:general(?:[- ]purpose)?|default|agent|sub-?agent|fork|self|build)$/i;

/** A sub-agent's kind, unless it is the ordinary one or repeats the name. */
export function telling(role: unknown, name: string): string | null {
  const text = str(role).trim();
  return !text || PLAIN_ROLES.test(text) || text.toLowerCase() === name.toLowerCase() ? null : text;
}
