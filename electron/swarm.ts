import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeConfigRoots, claudeProjectDir, codexDayDir, grokSessionsDir, kimiHomeDirs, kimiStateCwd, logRows, type LogRow } from "../src/core/replies.js";
import type { FoundAgent, FoundSwarm, SwarmQuery } from "../src/core/service/swarms.js";
import { agyTrace, claudeTrace, codexTasks, codexThread, codexTrace, grokTrace, kimiNames, kimiPrompt, kimiTrace, opencodeTrace, taskText, telling, type CodexThread, type Trace } from "../src/core/swarm-logs.js";
import type { SwarmAgentState } from "../src/shared/swarm.js";
import { follow, grokSessions, list, mtime, newTail, readStart, recentJsonl, rowsIn, subdirs, type Tail } from "./replies.js";

// Finds the logs of the sub-agents a CLI started in a folder, and reads each as it grows. Runs in
// the main process while a CLI works with ZERG MODE on, so it reads like electron/replies.ts does:
// with fs.promises, each log from where the last look stopped, and folders only once they changed.

/** A sub-agent's log is read from this far before its end the first time it is seen. */
const BACK_BYTES = 2 * 1024 * 1024;
/** The first line of a Codex rollout, which holds its whole instructions. */
const CODEX_HEAD_BYTES = 256 * 1024;
/** A CLI writes a sub-agent's first line this long before the terminal's own start at most. */
const START_SLACK_MS = 3000;
/** A log no look has asked for in this long is let go. */
const KEEP_MS = 10 * 60 * 1000;
/** Sub-agents that started others, followed this deep. */
const MAX_DEPTH = 4;

interface Followed {
  tail: Tail;
  trace: Trace | null;
  /** What the trace was made with besides the rows. */
  key: string;
  usedAt: number;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await fs.promises.readFile(file, "utf8")) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null; // still being written, or gone
  }
}

/** When a file was made: its birth time, or on a disk that keeps none, its last change. */
async function madeAt(file: string): Promise<number> {
  try {
    const stat = await fs.promises.stat(file);
    return stat.birthtimeMs > 0 ? Math.min(stat.birthtimeMs, stat.mtimeMs) : stat.mtimeMs;
  } catch {
    return 0;
  }
}

export class SwarmReader {
  private readonly logs = new Map<string, Followed>();
  private readonly born = new Map<string, number>();
  private readonly threads = new Map<string, CodexThread | null>();
  private readonly kimiCwd = new Map<string, boolean>();
  /** Codex threads started as a session's tasks, by their id. */
  private readonly tasks = new Map<string, { root: string; name: string; prompt: string }>();

  constructor(private readonly home: string = os.homedir()) {}

  /** The sub-agents started in `cwd` since `since`, by the session that started them. */
  async read(query: SwarmQuery): Promise<FoundSwarm[]> {
    const found = await this.find(query);
    const now = Date.now();
    for (const [file, log] of this.logs) if (now - log.usedAt > KEEP_MS) this.logs.delete(file);
    for (const cache of [this.born, this.threads, this.kimiCwd, this.tasks]) if (cache.size > 5000) cache.clear();
    return [...found].filter(([, agents]) => agents.length).map(([root, agents]) => ({ root, agents: agents.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id)) }));
  }

  private find(query: SwarmQuery): Promise<Map<string, FoundAgent[]>> {
    if (query.kind === "claude") return this.claude(query);
    if (query.kind === "codex") return this.codex(query);
    if (query.kind === "grok") return this.grok(query);
    if (query.kind === "kimi") return this.kimi(query);
    if (query.kind === "agy") return this.agy(query);
    return Promise.resolve(this.opencode(query));
  }

  /** A log's trace, made again only when the log grew or `key` (what else it depends on) changed. */
  private async trace(file: string, make: (rows: LogRow[]) => Trace, key = ""): Promise<Trace> {
    const log = this.logs.get(file) ?? { tail: newTail(), trace: null, key: "", usedAt: 0 };
    this.logs.set(file, log);
    log.usedAt = Date.now();
    const grew = await follow(file, log.tail, BACK_BYTES);
    if (grew || !log.trace || log.key !== key) {
      log.trace = make(rowsIn(log.tail));
      log.key = key;
    }
    return log.trace;
  }

  private async startOf(file: string): Promise<number> {
    const known = this.born.get(file);
    if (known) return known;
    const at = await madeAt(file);
    if (at) this.born.set(file, at);
    return at;
  }

  private agent(id: string, startedAt: number, touchedAt: number, trace: Trace, who: { name: string; role?: string | null; task?: string | null; model?: string | null; state?: SwarmAgentState | null; endedAt?: number | null }): FoundAgent {
    const state = who.state ?? trace.state ?? "working";
    return {
      id,
      name: who.name,
      role: who.role ?? null,
      task: who.task ?? trace.task,
      model: trace.model ?? who.model ?? null,
      state,
      startedAt,
      endedAt: state === "working" ? null : (who.endedAt ?? touchedAt),
      entries: trace.entries,
      touchedAt,
    };
  }

  // ---------------------------------------------------------------- Claude Code

  private async claude({ cwd, since }: SwarmQuery): Promise<Map<string, FoundAgent[]>> {
    const found = new Map<string, FoundAgent[]>();
    const real = await fs.promises.realpath(cwd).catch(() => cwd);
    const cwds = real === cwd ? [cwd] : [cwd, real];
    const projectDirs = new Set<string>();
    for (const c of cwds) {
      projectDirs.add(claudeProjectDir(this.home, c));
      const encoded = c.replaceAll(/[^A-Za-z0-9-]/g, "-");
      for (const root of claudeConfigRoots(this.home)) projectDirs.add(path.join(root, "projects", encoded));
    }
    for (const project of projectDirs) {
      for (const session of await recentJsonl(project, since)) {
        const root = path.basename(session, ".jsonl");
        if (found.has(root)) continue;
        const folder = path.join(project, root, "subagents");
        // A workflow's agents have a folder of their own.
        const folders = [folder, ...(await subdirs(path.join(folder, "workflows")))];
        const agents: FoundAgent[] = [];
        for (const dir of folders) {
          for (const entry of await list(dir)) {
            if (!/^agent-.+\.jsonl$/.test(entry.name)) continue;
            const file = path.join(dir, entry.name);
            const startedAt = await this.startOf(file);
            if (startedAt < since - START_SLACK_MS) continue;
            const metaFile = file.replace(/\.jsonl$/, ".meta.json");
            const meta = (await readJson(metaFile)) ?? {};
            const finishedAt = meta.finished === true ? await mtime(metaFile) : null;
            const trace = await this.trace(file, (rows) => claudeTrace(rows, cwd, finishedAt), String(finishedAt));
            const name = text(meta.name) || text(meta.description) || trace.task?.slice(0, 48) || "agent";
            agents.push(this.agent(entry.name.slice("agent-".length, -".jsonl".length), startedAt, await mtime(file), trace, { name, role: telling(meta.agentType, name), model: text(meta.model) || null }));
          }
        }
        found.set(root, agents);
      }
    }
    return found;
  }

  // ---------------------------------------------------------------- Codex

  private async codex({ cwd, since }: SwarmQuery): Promise<Map<string, FoundAgent[]>> {
    const now = new Date();
    const days = new Set(Array.from({ length: 7 }, (_, i) => codexDayDir(this.home, new Date(now.getTime() - i * 24 * 60 * 60 * 1000))));
    const roots = new Map<string, string>();
    const files = new Map<string, { file: string; thread: CodexThread }>();
    for (const day of days) {
      for (const file of await recentJsonl(day, since, "rollout-", (item) => this.threads.get(item) === null)) {
        let thread = this.threads.get(file);
        if (thread === undefined) {
          const head = await readStart(file, CODEX_HEAD_BYTES);
          // Its first line isn't whole yet: the next look reads it.
          if (!head?.includes("\n")) continue;
          thread = codexThread(logRows(head.slice(0, head.indexOf("\n")))[0]);
          this.threads.set(file, thread);
        }
        if (!thread) continue;
        files.set(thread.id, { file, thread });
        if (!thread.child && thread.cwd === cwd) roots.set(thread.id, file);
      }
    }
    // Threads of their own that a session started as its tasks: only its log says so, and not for good (it is read near its end).
    for (const [root, file] of roots) {
      if (this.tasks.has(root)) continue;
      await this.trace(file, () => ({ entries: [], state: null, model: null, task: null }));
      for (const task of codexTasks(this.logs.get(file)?.tail.rows ?? [])) if (task.id !== root) this.tasks.set(task.id, { root, name: task.name, prompt: task.prompt });
    }
    const found = new Map<string, FoundAgent[]>();
    for (const [id, { file, thread }] of files) {
      const task = this.tasks.get(id);
      const root = task?.root ?? thread.root;
      if (!roots.has(root) || (!task && !thread.child)) continue;
      const startedAt = await this.startOf(file);
      if (startedAt < since - START_SLACK_MS) continue;
      const trace = await this.trace(file, (rows) => codexTrace(rows, thread.cwd, thread.child?.from));
      const name = task?.name ?? thread.child?.name ?? "agent";
      found.set(root, [...(found.get(root) ?? []), this.agent(id, startedAt, await mtime(file), trace, { name, role: thread.child?.nickname, task: task ? taskText(task.prompt, cwd) : null })]);
    }
    return found;
  }

  // ---------------------------------------------------------------- Grok Build

  private async grok({ cwd, since }: SwarmQuery): Promise<Map<string, FoundAgent[]>> {
    const found = new Map<string, FoundAgent[]>();
    for (const { session } of await grokSessions(this.home, cwd, since)) {
      found.set(path.basename(session), await this.grokChildren(session, cwd, since, 0));
    }
    return found;
  }

  private async grokChildren(session: string, cwd: string, since: number, depth: number): Promise<FoundAgent[]> {
    const agents: FoundAgent[] = [];
    for (const dir of await subdirs(path.join(session, "subagents"))) {
      const meta = await readJson(path.join(dir, "meta.json"));
      if (!meta) continue;
      const startedAt = Date.parse(text(meta.started_at)) || (await this.startOf(dir));
      if (startedAt < since - START_SLACK_MS) continue;
      const id = text(meta.child_session_id) || path.basename(dir);
      const childCwd = text(meta.child_cwd) || cwd;
      const child = path.join(grokSessionsDir(this.home, childCwd), id);
      const log = path.join(child, "updates.jsonl");
      const trace = await this.trace(log, (rows) => grokTrace(rows, childCwd));
      const name = text(meta.description) || "agent";
      const status = text(meta.status);
      const state: SwarmAgentState | null = status === "completed" ? "done" : status === "failed" ? "failed" : status === "cancelled" ? "stopped" : null;
      agents.push(
        this.agent(id, startedAt, (await mtime(log)) || startedAt, trace, {
          name,
          role: telling(meta.subagent_type, name),
          task: taskText(text(meta.prompt), childCwd),
          model: text(meta.effective_model_id) || null,
          state,
          endedAt: Date.parse(text(meta.completed_at)) || null,
        }),
      );
      if (depth < MAX_DEPTH) agents.push(...(await this.grokChildren(child, childCwd, since, depth + 1)));
    }
    return agents;
  }

  // ---------------------------------------------------------------- Kimi Code

  private async kimi({ cwd, since }: SwarmQuery): Promise<Map<string, FoundAgent[]>> {
    const found = new Map<string, FoundAgent[]>();
    for (const base of kimiHomeDirs(this.home)) {
      for (const folder of await subdirs(path.join(base, "sessions"))) {
        for (const session of await subdirs(folder)) {
          const agentsDir = path.join(session, "agents");
          if ((await mtime(agentsDir)) < since - START_SLACK_MS) continue;
          if (!this.kimiCwd.has(session)) {
            const state = await readStart(path.join(session, "state.json"), 1024 * 1024);
            if (!state) continue;
            this.kimiCwd.set(session, kimiStateCwd(state) === cwd);
          }
          if (!this.kimiCwd.get(session)) continue;
          const dirs = (await subdirs(agentsDir)).filter((dir) => path.basename(dir) !== "main");
          if (!dirs.length) continue;
          const mainLog = path.join(agentsDir, "main", "wire.jsonl");
          await this.trace(mainLog, () => ({ entries: [], state: null, model: null, task: null }));
          const names = kimiNames(this.logs.get(mainLog)?.tail.rows ?? []);
          const agents: FoundAgent[] = [];
          for (const dir of dirs) {
            const file = path.join(dir, "wire.jsonl");
            const startedAt = await this.startOf(file);
            if (!startedAt || startedAt < since - START_SLACK_MS) continue;
            const trace = await this.trace(file, (rows) => kimiTrace(rows, cwd));
            const prompt = kimiPrompt(this.logs.get(file)?.tail.rows ?? []);
            const name = (prompt && names.find((item) => prompt.includes(item.prompt))?.name) || trace.task?.slice(0, 48) || path.basename(dir);
            agents.push(this.agent(path.basename(dir), startedAt, await mtime(file), trace, { name }));
          }
          found.set(path.basename(session), agents);
        }
      }
    }
    return found;
  }

  // ---------------------------------------------------------------- Antigravity

  private async agy({ cwd, since }: SwarmQuery): Promise<Map<string, FoundAgent[]>> {
    const brain = path.join(this.home, ".gemini", "antigravity-cli", "brain");
    const found = new Map<string, FoundAgent[]>();
    const parents = new Map<string, string>();
    for (const conversation of await subdirs(brain)) {
      const folder = path.join(conversation, ".system_generated", "subagents");
      if ((await mtime(folder)) < since - START_SLACK_MS) continue;
      const root = path.basename(conversation);
      const agents: FoundAgent[] = [];
      for (const entry of await list(folder)) {
        if (!entry.name.endsWith(".json")) continue;
        const note = path.join(folder, entry.name);
        const startedAt = await this.startOf(note);
        if (startedAt < since - START_SLACK_MS) continue;
        const meta = await readJson(note);
        const id = text(meta?.conversationId);
        if (!meta || !id) continue;
        parents.set(id, root);
        const uris = Array.isArray(meta.workspaceUris) ? meta.workspaceUris.map(text) : [];
        if (!uris.some((uri) => fileUriPath(uri) === cwd)) continue;
        const about = (meta.subagentDescriptor ?? {}) as Record<string, unknown>;
        const name = text(about.role) || text(about.typeName) || "agent";
        const log = path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl");
        const trace = await this.trace(log, (rows) => agyTrace(rows, cwd));
        const gone = trace.state === "working" && text(meta.state) !== "" && !/ALIVE|RUNNING|ACTIVE/.test(text(meta.state));
        agents.push(this.agent(id, startedAt, (await mtime(log)) || startedAt, trace, { name, role: telling(about.typeName, name), state: gone ? "stopped" : null }));
      }
      found.set(root, agents);
    }
    // A sub-agent's own sub-agents belong to the conversation the person is in.
    for (const [root, agents] of [...found]) {
      let top = root;
      for (let depth = 0; depth < MAX_DEPTH && parents.has(top); depth += 1) top = parents.get(top) as string;
      if (top === root) continue;
      found.delete(root);
      found.set(top, [...(found.get(top) ?? []), ...agents]);
    }
    return found;
  }

  // ---------------------------------------------------------------- OpenCode

  private opencodeCache = new Map<string, { stamp: string; found: Map<string, FoundAgent[]> }>();

  private opencode({ cwd, since }: SwarmQuery): Map<string, FoundAgent[]> {
    const found = new Map<string, FoundAgent[]>();
    const file = path.join(process.env.XDG_DATA_HOME || path.join(this.home, ".local", "share"), "opencode", "opencode.db");
    let dbStat: fs.Stats;
    try {
      dbStat = fs.statSync(file);
    } catch {
      return found;
    }
    let walStamp = "";
    try {
      const ws = fs.statSync(`${file}-wal`);
      walStamp = `${ws.mtimeMs}:${ws.size}`;
    } catch {
      /* no wal */
    }
    const stamp = `${dbStat.mtimeMs}:${dbStat.size}:${walStamp}:${since}`;
    const cached = this.opencodeCache.get(cwd);
    if (cached && cached.stamp === stamp) return cached.found;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
      // The tables OpenCode 2 keeps; an older one's sub-agents aren't shown.
      if (!tables.has("session_v2") || !tables.has("session_part")) return found;
      const children = db
        .prepare(
          `SELECT c.id, c.parent_id, c.title, c.agent, c.model, c.time_created, c.time_updated, c.time_busy, c.time_idle, c.idle_outcome
           FROM session_v2 c JOIN session_v2 p ON p.id = c.parent_id
           WHERE p.directory = ? AND c.time_created >= ? ORDER BY c.time_created LIMIT 100`,
        )
        .all(cwd, since - START_SLACK_MS) as Array<Record<string, unknown>>;
      const parts = db.prepare("SELECT data, time_updated FROM session_part WHERE session_id = ? ORDER BY time_created DESC, ordinal DESC LIMIT 60");
      const opening = tables.has("session_message") ? db.prepare("SELECT type, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq LIMIT 2") : null;
      for (const child of children) {
        const id = text(child.id);
        const rows = parts.all(id) as Array<{ data?: unknown; time_updated?: unknown }>;
        const trace = opencodeTrace(rows.reverse().flatMap((row) => logRows(text(row.data))), cwd);
        const idle = Number(child.time_idle) || 0;
        const busy = Number(child.time_busy) || 0;
        const outcome = text(child.idle_outcome);
        const state: SwarmAgentState = !idle || busy > idle ? "working" : outcome === "succeeded" || !outcome ? "done" : /fail|error/.test(outcome) ? "failed" : "stopped";
        const name = text(child.title) || "agent";
        const messages = ((opening?.all(id) ?? []) as Array<{ type?: unknown; data?: unknown }>).map((row) => ({ type: row.type, ...logRows(text(row.data))[0] }) as LogRow);
        const asked = messages.find((message) => message.type === "user");
        const model = (messages.find((message) => message.type === "assistant")?.model ?? {}) as { id?: unknown };
        const touched = Math.max(Number(child.time_updated) || 0, ...rows.map((row) => Number(row.time_updated) || 0));
        const root = text(child.parent_id);
        found.set(root, [...(found.get(root) ?? []), this.agent(id, Number(child.time_created), touched, trace, { name, role: telling(child.agent, name), task: taskText(text(asked?.text).replace(/^You are a subagent spawned by another session\.\s*/, ""), cwd), model: text(model.id) || null, state, endedAt: idle || null })]);
      }
      this.opencodeCache.set(cwd, { stamp, found });
      if (this.opencodeCache.size > 32) this.opencodeCache.delete(this.opencodeCache.keys().next().value!);
    } catch {
      /* busy or being updated; the next look reads it */
    } finally {
      try {
        db?.close();
      } catch {
        /* already closed */
      }
    }
    return found;
  }
}

function fileUriPath(uri: string): string {
  try {
    const url = new URL(uri);
    return url.protocol === "file:" ? decodeURIComponent(url.pathname) : "";
  } catch {
    return "";
  }
}
