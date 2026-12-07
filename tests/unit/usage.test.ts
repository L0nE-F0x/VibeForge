import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { mergeUsageDays, SLICE_BYTES, UsageScanner } from "../../src/core/usage.js";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const NOW = new Date(2026, 8, 26, 21, 0, 0);
const at = (daysAgo: number, hour = 12) => new Date(2026, 8, 26 - daysAgo, hour, 0, 0).toISOString();
const claudeLine = (id: string, when: string, usage: Record<string, number>, model = "claude-opus-5-5") =>
  JSON.stringify({ type: "assistant", timestamp: when, requestId: `req-${id}`, message: { id, model, usage } });

describe("usage", () => {
  it("adds up Claude Code, Codex, Grok and Gemini logs per day, once per model call", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const session = path.join(home, ".claude", "projects", "-p", "one.jsonl");
    const call = { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 };
    // One message spread over two content blocks, each repeating its usage.
    write(session, [claudeLine("m1", at(0), call), claudeLine("m1", at(0), call), claudeLine("m2", at(1), call, "claude-opus-5"), ""].join("\n"));
    // A resumed session copies earlier messages into its new file.
    write(path.join(home, ".claude", "projects", "-p", "two.jsonl"), `${claudeLine("m1", at(0), call)}\n${claudeLine("m3", at(9), call)}\n`);
    write(
      path.join(home, ".codex", "sessions", "2026", "09", "26", "rollout-a.jsonl"),
      [
        JSON.stringify({ timestamp: at(0), type: "turn_context", payload: { model: "gpt-5-codex" } }),
        JSON.stringify({
          timestamp: at(0),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 40, total_tokens: 340 } },
            rate_limits: { primary: { used_percent: 42, window_minutes: 300, resets_in_seconds: 36000 }, secondary: { used_percent: 12.5, window_minutes: 10080, resets_at: NOW.getTime() / 1000 - 5 } },
          },
        }),
        "",
      ].join("\n"),
    );
    write(
      path.join(home, ".grok", "sessions", "%2Fp", "s1", "usage.json"),
      JSON.stringify({ turns: [{ endedAt: at(2), modelUsage: { "grok-4.7-build": { totalTokens: 5000, cachedReadTokens: 4000, outputTokens: 70 } } }] }),
    );
    write(
      path.join(home, ".gemini", "tmp", "abc", "chats", "session-1.json"),
      JSON.stringify({ messages: [{ type: "user" }, { type: "gemini", timestamp: at(0), model: "gemini-3-pro", tokens: { input: 80, output: 20, cached: 10, thoughts: 5, tool: 0, total: 105 } }] }),
    );

    const scanner = new UsageScanner(home, { now: () => NOW, env: {} });
    const first = await scanner.scan();
    const by = (id: string) => first.sources.find((source) => source.id === id)!;
    expect(first.sources.map((source) => source.id)).toEqual(["claude", "codex", "grok", "gemini"]);
    expect(by("claude").periods.today.tokens).toEqual({ total: 1160, cached: 1000, output: 50 });
    expect(by("claude").periods.week.tokens.total).toBe(2320);
    expect(by("claude").periods.week.bars).toEqual([0, 0, 0, 0, 0, 1160, 1160]);
    expect(by("claude").periods.week.models).toHaveLength(2);
    expect(by("claude").periods.week.models).toContainEqual({ model: "claude-opus-5", total: 1160 });
    // m3, nine days ago, is in the month and all time but not the week.
    expect(by("claude").periods.month.tokens.total).toBe(3480);
    expect(by("claude").periods.month.bars).toHaveLength(30);
    expect(by("claude").periods.month.bars.slice(-10)).toEqual([1160, 0, 0, 0, 0, 0, 0, 0, 1160, 1160]);
    expect(by("claude").periods.all.tokens.total).toBe(3480);
    expect(by("claude").periods.all.bars).toEqual([1160, 2320]);
    expect(by("claude").since).toBe("2026-09-17");
    expect(by("codex").periods.today).toMatchObject({ tokens: { total: 340, cached: 200, output: 40 }, models: [{ model: "gpt-5-codex", total: 340 }] });
    // The weekly limit already reset, so only the 5-hour one is left.
    expect(by("codex").limits).toEqual([{ windowMinutes: 300, usedPercent: 42, resetsAt: new Date(Date.parse(at(0)) + 36_000_000).toISOString() }]);
    expect(by("codex").limitsAt).toBe(at(0));
    expect(by("grok").periods.week.bars[4]).toBe(5000);
    // All time goes back to Claude's first week for every CLI, so the columns line up.
    expect(by("grok").periods.all.bars).toEqual([0, 5000]);
    expect(by("grok").since).toBe("2026-09-24");
    expect(by("gemini").periods.today.tokens).toEqual({ total: 105, cached: 10, output: 25 });

    const museAt = new Date(at(0)).getTime() * 1000;
    const museCall = (id: string, stream: string) =>
      JSON.stringify({
        id,
        stream: { id: stream },
        recorded_at: museAt,
        payload: { event: { kind: "model_completed", model: "muse-spark-1.3", usage: { input_tokens: 100, cache_read_tokens: 80, cache_write_tokens: 5, output_tokens: 20, reasoning_tokens: 7 } } },
      });
    const museDir = path.join(home, ".local", "share", "muse", "sessions", "2026", "09", "26", "sess");
    write(
      path.join(museDir, "session.jsonl"),
      [
        museCall("a", "sess"),
        museCall("a", "sess"),
        JSON.stringify({
          id: "lim",
          recorded_at: museAt,
          payload: { event: { kind: "note", subscription: { window: { used_percent: 10, window_duration_mins: 300, resets_at: NOW.getTime() / 1000 + 3600 }, weekly: { used_percent: 4, resets_at: NOW.getTime() / 1000 - 5 } } } },
        }),
        "",
      ].join("\n"),
    );
    write(path.join(museDir, "subagent", "child", "session.jsonl"), `${museCall("b", "child")}\n`);
    const withMuse = await new UsageScanner(home, { now: () => NOW, env: {} }).scan();
    const muse = withMuse.sources.find((source) => source.id === "muse")!;
    expect(muse.periods.today.tokens).toEqual({ total: 250, cached: 160, output: 40 });
    expect(muse.periods.today.models).toEqual([{ model: "muse-spark-1.3", total: 250 }]);
    expect(muse.limits).toEqual([{ windowMinutes: 300, usedPercent: 10, resetsAt: new Date(NOW.getTime() + 3_600_000).toISOString() }]);
    expect(muse.limitsAt).toBe(at(0));

    // A log that grows is read from where the last pass stopped.
    fs.appendFileSync(session, `${claudeLine("m4", at(0), { input_tokens: 1, output_tokens: 1 })}\n`);
    const second = await scanner.scan();
    expect(second.sources.find((source) => source.id === "claude")!.periods.today.tokens.total).toBe(1162);
  });

  it("reads a large log a slice at a time, with a turn for the app between slices", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const file = path.join(home, ".claude", "projects", "-p", "big.jsonl");
    const call = { input_tokens: 10, output_tokens: 5 };
    // Long lines of tool output between the calls, as in a real session. Two-byte characters
    // throughout, so some slice ends in the middle of one.
    const lines: string[] = [];
    for (let index = 0; index < 400; index += 1) {
      lines.push(JSON.stringify({ type: "user", timestamp: at(0), message: { content: "é".repeat(5001) } }));
      lines.push(claudeLine(`m${index}`, at(0), call, "claude-ü"));
    }
    write(file, `${lines.join("\n")}\n`);
    const size = fs.statSync(file).size;
    expect(size).toBeGreaterThan(3 * SLICE_BYTES);

    const reads: Array<{ length: number; position: number }> = [];
    const open = fs.promises.open;
    const spy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
      Object.assign(handle, {
        read: (buffer: Buffer, offset: number, length: number, position: number) => {
          reads.push({ length, position });
          return read(buffer, offset, length, position);
        },
      });
      return handle;
    });
    let turns = 0;
    let ticking = true;
    const tick = () => {
      if (!ticking) return;
      turns += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    try {
      const scanner = new UsageScanner(home, { now: () => NOW, env: {} });
      const [claude] = (await scanner.scan()).sources;
      expect(claude.periods.today.models).toEqual([{ model: "claude-ü", total: 400 * 15 }]);
      expect(Math.max(...reads.map((item) => item.length))).toBe(SLICE_BYTES);
      expect(reads.length).toBe(Math.ceil(size / SLICE_BYTES));
      expect(turns).toBeGreaterThanOrEqual(reads.length);

      // A line still being written waits for the next pass, which reads only what was added.
      const late = claudeLine("late", at(0), call, "claude-ü");
      fs.appendFileSync(file, late.slice(0, 40));
      reads.length = 0;
      expect((await scanner.scan()).sources[0].periods.today.tokens.total).toBe(400 * 15);
      expect(reads).toEqual([{ length: 40, position: size }]);
      fs.appendFileSync(file, `${late.slice(40)}\n`);
      reads.length = 0;
      expect((await scanner.scan()).sources[0].periods.today.tokens.total).toBe(401 * 15);
      expect(reads).toEqual([{ length: Buffer.byteLength(late) + 1, position: size }]);
    } finally {
      ticking = false;
      spy.mockRestore();
    }
  });

  it("counts Kimi Code's usage records, turn and session alike", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const record = (scope: string, when: string, usage: Record<string, number>, model = "kimi-code/k3") =>
      JSON.stringify({ type: "usage.record", agentId: "main", model, usage, usageScope: scope, time: Date.parse(when) });
    write(
      path.join(home, ".kimi-code", "sessions", "wd_p_1", "session_a", "agents", "main", "wire.jsonl"),
      [
        JSON.stringify({ type: "token_counting.measured", agentId: "main", tokens: 999, time: Date.parse(at(0)) }),
        JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", usage: { inputOther: 999, output: 999 } } }),
        record("turn", at(0), { inputOther: 100, output: 20, inputCacheRead: 1000, inputCacheCreation: 5 }),
        record("session", at(0), { inputOther: 50, output: 10, inputCacheRead: 0, inputCacheCreation: 0 }),
        record("turn", at(1), { inputOther: 7, output: 3, inputCacheRead: 0, inputCacheCreation: 0 }, "kimi-code/kimi-for-coding"),
        "",
      ].join("\n"),
    );
    const [kimi] = (await new UsageScanner(home, { now: () => NOW, env: {} }).scan()).sources;
    expect(kimi.id).toBe("kimi");
    expect(kimi.periods.today.tokens).toEqual({ total: 1185, cached: 1000, output: 30 });
    expect(kimi.periods.week.models).toEqual([
      { model: "kimi-code/k3", total: 1185 },
      { model: "kimi-code/kimi-for-coding", total: 10 },
    ]);
    // KIMI_CODE_HOME moves it.
    expect((await new UsageScanner(home, { now: () => NOW, env: { KIMI_CODE_HOME: path.join(home, "elsewhere") } }).scan()).sources).toEqual([]);
  });

  it("keeps each day in its ledger after the CLI clears the log", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const ledger = path.join(home, "data", "usage-days.json");
    const old = path.join(home, ".claude", "projects", "-p", "old.jsonl");
    const call = { input_tokens: 100, output_tokens: 20 };
    write(old, `${claudeLine("a", at(40), call)}\n${claudeLine("b", at(3), call)}\n`);
    const scanner = () => new UsageScanner(home, { now: () => NOW, env: {}, ledger });

    const first = (await scanner().scan()).sources[0];
    expect(first.periods.all.tokens.total).toBe(240);
    expect(first.periods.month.tokens.total).toBe(120);
    expect(first.since).toBe("2026-08-17");
    // A column per 7 days, back to the first week with tokens (40 days ago is in the sixth week back).
    expect(first.periods.all.bars).toEqual([120, 0, 0, 0, 0, 120]);
    const saved = JSON.parse(fs.readFileSync(ledger, "utf8"));
    expect(saved.scanned).toMatchObject({ claude: "2026-09-26", kimi: "2026-09-26" });
    expect(saved.days.claude["2026-08-17"]["claude-opus-5-5"]).toEqual({ total: 120, cached: 0, output: 20 });

    // Claude Code deletes the log; a new VibeForge still counts both days.
    fs.rmSync(old);
    const after = (await scanner().scan()).sources[0];
    expect(after.periods.all.tokens.total).toBe(240);
    expect(after.periods.week.tokens.total).toBe(120);
  });

  it("reads the days it missed while closed, and only the week once caught up", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const ledger = path.join(home, "usage-days.json");
    const file = path.join(home, ".claude", "projects", "-p", "s.jsonl");
    // Last opened 12 days ago; a session that ended 10 days ago was never seen.
    write(ledger, JSON.stringify({ scanned: "2026-09-14", days: { claude: { "2026-09-14": { "claude-opus-5-5": { total: 5, cached: 0, output: 1 } } } } }));
    write(file, `${claudeLine("x", at(10), { input_tokens: 50 })}\n`);
    const ten = new Date(2026, 8, 16, 18).getTime() / 1000;
    fs.utimesSync(file, ten, ten);
    // A log older than the last pass isn't read again.
    const stale = path.join(home, ".claude", "projects", "-p", "stale.jsonl");
    write(stale, `${claudeLine("y", at(20), { input_tokens: 999 })}\n`);
    const twenty = new Date(2026, 8, 6, 18).getTime() / 1000;
    fs.utimesSync(stale, twenty, twenty);

    const scanner = new UsageScanner(home, { now: () => NOW, env: {}, ledger });
    const first = (await scanner.scan()).sources[0];
    expect(first.periods.all.tokens.total).toBe(55);
    expect(first.periods.month.bars.slice(-13, -9)).toEqual([5, 0, 50, 0]);

    // Caught up: the next pass reads the week only, and the ledger keeps the rest.
    fs.appendFileSync(file, `${claudeLine("z", at(0), { input_tokens: 7 })}\n`);
    const second = (await scanner.scan()).sources[0];
    expect(second.periods.all.tokens.total).toBe(62);
    expect(second.periods.today.tokens.total).toBe(7);
  });

  it("reads all of a CLI's logs once when 2.3.0's ledger hasn't seen it", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const ledger = path.join(home, "usage-days.json");
    // 2.3.0 wrote one day for every CLI it read, and didn't read Kimi.
    write(ledger, JSON.stringify({ scanned: "2026-09-26", days: { claude: { "2026-09-25": { "claude-opus-5-5": { total: 5, cached: 0, output: 1 } } } } }));
    const old = new Date(2026, 8, 6, 18).getTime() / 1000;
    const kimi = path.join(home, ".kimi-code", "sessions", "wd_p_1", "session_a", "agents", "main", "wire.jsonl");
    write(kimi, `${JSON.stringify({ type: "usage.record", model: "kimi-code/k3", usage: { inputOther: 40 }, usageScope: "turn", time: Date.parse(at(20)) })}\n`);
    fs.utimesSync(kimi, old, old);
    const claude = path.join(home, ".claude", "projects", "-p", "s.jsonl");
    write(claude, `${claudeLine("y", at(20), { input_tokens: 999 })}\n`);
    fs.utimesSync(claude, old, old);

    const sources = (await new UsageScanner(home, { now: () => NOW, env: {}, ledger }).scan()).sources;
    expect(sources.find((source) => source.id === "kimi")!.periods.all.tokens.total).toBe(40);
    // Claude's old log was already behind its last pass, so it isn't read again.
    expect(sources.find((source) => source.id === "claude")!.periods.all.tokens.total).toBe(5);
    expect(JSON.parse(fs.readFileSync(ledger, "utf8")).scanned).toMatchObject({ claude: "2026-09-26", kimi: "2026-09-26" });
  });

  it("starts over from a ledger it can't read", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const ledger = path.join(home, "usage-days.json");
    write(ledger, JSON.stringify({ scanned: 12, days: { claude: { "not a day": {}, "2026-09-25": { m: { total: "lots" }, n: { total: 3 } } }, codex: null } }));
    write(path.join(home, ".claude", "projects", "-p", "s.jsonl"), `${claudeLine("a", at(0), { input_tokens: 10 })}\n`);
    const [claude] = (await new UsageScanner(home, { now: () => NOW, env: {}, ledger }).scan()).sources;
    expect(claude.periods.all.tokens.total).toBe(13);
    expect(claude.periods.all.models).toEqual([{ model: "claude-opus-5-5", total: 10 }, { model: "n", total: 3 }]);
    expect(Object.keys(JSON.parse(fs.readFileSync(ledger, "utf8")).days.claude)).toEqual(["2026-09-25", "2026-09-26"]);
  });

  it("counts Antigravity CLI's SQLite conversation databases, once per model call", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const varint = (value: number): number[] => {
      const out: number[] = [];
      let v = value;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v);
      return out;
    };
    const fieldVarint = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
    const fieldBytes = (field: number, bytes: number[] | Buffer) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
    const fieldStr = (field: number, text: string) => fieldBytes(field, Buffer.from(text, "utf8"));

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const dbFile = path.join(home, ".gemini", "antigravity-cli", "conversations", "c1.db");
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, type TEXT, data BLOB, metadata BLOB);");
    db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, step_indices TEXT, data BLOB);");

    const stepSec = Math.floor(Date.parse(at(0)) / 1000);
    const stepMeta = Buffer.from([...fieldBytes(1, fieldVarint(1, stepSec)), ...fieldBytes(9, fieldStr(7, "msg-argon-1"))]);
    db.prepare("INSERT INTO steps (idx, type, metadata) VALUES (?, ?, ?)").run(5, "PLANNER_RESPONSE", stepMeta);

    const usageStats = [...fieldVarint(2, 500), ...fieldVarint(3, 150), ...fieldVarint(4, 50), ...fieldVarint(5, 2000), ...fieldStr(7, "msg-argon-1")];
    const chatMeta = [...fieldBytes(4, usageStats), ...fieldStr(19, "gemini-4-argon-trial"), ...fieldBytes(20, [...fieldStr(1, "last_step_index"), ...fieldStr(2, "5")])];
    const genData = Buffer.from(fieldBytes(1, chatMeta));
    db.prepare("INSERT INTO gen_metadata (idx, step_indices, data) VALUES (?, ?, ?)").run(0, "[5]", genData);
    // Duplicate message_id in another row is counted only once.
    db.prepare("INSERT INTO gen_metadata (idx, step_indices, data) VALUES (?, ?, ?)").run(1, "[5]", genData);
    db.close();

    const [agy] = (await new UsageScanner(home, { now: () => NOW, env: {} }).scan()).sources;
    expect(agy.id).toBe("agy");
    expect(agy.periods.today.tokens).toEqual({ total: 2700, cached: 2000, output: 150 });
    expect(agy.periods.today.models).toEqual([{ model: "gemini-4-argon-trial", total: 2700 }]);
  });

  it("counts OpenCode's database once per model call, 2.x and 1.x tables alike, and sees writes still in its WAL", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const dbFile = path.join(home, ".local", "share", "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const db = new DatabaseSync(dbFile);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, fork_session_id TEXT, time_created INTEGER NOT NULL);");
    db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);");
    db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);");
    const tokens = (input: number, output: number, reasoning = 0, read = 0, write = 0) => ({ input, output, reasoning, cache: { read, write } });
    const step = db.prepare("INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)");
    const v2 = (id: string, session: string, when: string, used: object, model = "claude-sonnet-5") =>
      step.run(id, session, "assistant", Date.parse(when), JSON.stringify({ model: { id: model, providerID: "anthropic" }, tokens: used }));
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run("ses_a", null, Date.parse(at(1)));
    // A fork made at 15:00 starts with a copy of the parent's earlier messages.
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run("ses_fork", "ses_a", Date.parse(at(0, 15)));
    step.run("msg_user", "ses_a", "user", Date.parse(at(0)), JSON.stringify({ text: "hi" }));
    v2("msg_a", "ses_a", at(0), tokens(100, 20, 5, 1000, 50));
    v2("msg_copy", "ses_fork", at(0, 11), tokens(100, 20, 5, 1000, 50));
    v2("msg_fork", "ses_fork", at(0, 16), tokens(1, 1));
    // 1.x history: one message 2.x copied over under the same id, one only in the old table.
    const v1 = db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)");
    v1.run("msg_a", "ses_a", Date.parse(at(0)), JSON.stringify({ role: "assistant", modelID: "claude-sonnet-5", tokens: tokens(100, 20, 5, 1000, 50) }));
    v1.run("msg_old", "ses_old", Date.parse(at(1)), JSON.stringify({ role: "assistant", modelID: "grok-code", tokens: tokens(10, 2) }));
    v1.run("msg_ask", "ses_old", Date.parse(at(1)), JSON.stringify({ role: "user" }));

    const scanner = new UsageScanner(home, { now: () => NOW, env: {} });
    const [opencode] = (await scanner.scan()).sources;
    expect(opencode.id).toBe("opencode");
    expect(opencode.periods.today.tokens).toEqual({ total: 1177, cached: 1000, output: 26 });
    expect(opencode.periods.week.models).toEqual([
      { model: "claude-sonnet-5", total: 1177 },
      { model: "grok-code", total: 12 },
    ]);

    // With the connection open the write waits in opencode.db-wal, and opencode.db itself doesn't change.
    v2("msg_b", "ses_a", at(0, 18), tokens(3, 0));
    expect(fs.existsSync(`${dbFile}-wal`)).toBe(true);
    const [after] = (await scanner.scan()).sources;
    expect(after.periods.today.tokens.total).toBe(1180);
    db.close();
    // XDG_DATA_HOME moves it.
    expect((await new UsageScanner(home, { now: () => NOW, env: { XDG_DATA_HOME: path.join(home, "elsewhere") } }).scan()).sources).toEqual([]);
  });

  it("counts Copilot CLI's usage records once, across a session and its fork", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const record = (usageId: string, when: string, usage: Record<string, number>, model = "claude-sonnet-4.5") =>
      JSON.stringify({ id: `ev-${usageId}`, timestamp: when, parentId: null, type: "session.usage_record", data: { usage: { model, ...usage, accounting: { sourceSessionId: "s1", sequence: 1, usageId } } } });
    const call = { inputTokens: 1200, outputTokens: 30, cacheReadTokens: 1000, cacheWriteTokens: 50, reasoningTokens: 10 };
    write(
      path.join(home, ".copilot", "session-state", "s1", "events.jsonl"),
      [
        JSON.stringify({ id: "ev-0", timestamp: at(0), type: "assistant.usage", ephemeral: true, data: { model: "claude-sonnet-4.5", inputTokens: 999, outputTokens: 999 } }),
        record("u1", at(0), call),
        record("u2", at(1), { inputTokens: 100, outputTokens: 10 }, "gpt-5.3"),
        // Running totals that repeat the records above.
        JSON.stringify({ id: "ev-9", timestamp: at(0), type: "session.shutdown", data: { modelMetrics: { "claude-sonnet-4.5": { usage: { inputTokens: 1200, outputTokens: 30 } } } } }),
        "",
      ].join("\n"),
    );
    write(path.join(home, ".copilot", "session-state", "s2", "events.jsonl"), [record("u1", at(0), call), record("u3", at(0), { inputTokens: 5, outputTokens: 1 }), ""].join("\n"));

    const [copilot] = (await new UsageScanner(home, { now: () => NOW, env: {} }).scan()).sources;
    expect(copilot.id).toBe("copilot");
    expect(copilot.periods.today.tokens).toEqual({ total: 1236, cached: 1000, output: 31 });
    expect(copilot.periods.week.models).toEqual([
      { model: "claude-sonnet-4.5", total: 1236 },
      { model: "gpt-5.3", total: 110 },
    ]);
    // COPILOT_HOME moves it.
    expect((await new UsageScanner(home, { now: () => NOW, env: { COPILOT_HOME: path.join(home, "elsewhere") } }).scan()).sources).toEqual([]);
  });

  it("pools paired machines' daily counts without altering this machine's own ledger", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-usage-"));
    const ledger = path.join(home, "data", "usage-days.json");
    const session = path.join(home, ".claude", "projects", "-p", "desk.jsonl");
    let changedCalls = 0;
    write(session, `${claudeLine("d1", at(0), { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50 }, "claude-opus-5-5")}\n`);
    const morning = new Date(2026, 8, 26, 10).getTime() / 1000;
    fs.utimesSync(session, morning, morning);

    const scanner = new UsageScanner(home, { now: () => NOW, env: {}, ledger, onChanged: () => (changedCalls += 1) });
    const snap = await scanner.snapshot();
    expect(changedCalls).toBe(1);
    expect(snap.days.claude["2026-09-26"]["claude-opus-5-5"]).toEqual({ total: 550, cached: 400, output: 50 });

    // Waiting on a paired machine that hasn't shared usage yet keeps local counts and notes the machine.
    const waiting = await scanner.scanPooled({ peers: [], waitingNames: ["Laptop"] });
    expect(waiting.waitingMachines).toEqual(["Laptop"]);
    expect(waiting.pooledMachines).toBeUndefined();
    expect(waiting.sources[0].periods.today.tokens.total).toBe(550);

    // Laptop brings months of older history, overlapping today on Claude, plus Codex and a future CLI never used on Desktop.
    const pooled = await scanner.scanPooled({
      peers: [
        {
          name: "Laptop",
          days: {
            claude: {
              "2026-08-17": { "claude-sonnet-4-5": { total: 20_000, cached: 15_000, output: 1_000 } },
              "2026-09-26": { "claude-opus-5-5": { total: 1_450, cached: 1_000, output: 150 } },
            },
            codex: {
              "2026-09-25": { "gpt-5-codex": { total: 4_000, cached: 3_000, output: 200 } },
            },
            futurecli: {
              "2026-09-26": { "future-1": { total: 300, cached: 0, output: 50 } },
            },
          },
          lastAt: {
            claude: "2026-09-26T20:30:00.000Z",
            codex: "2026-09-25T18:00:00.000Z",
          },
        },
      ],
      waitingNames: ["Mini"],
    });
    expect(pooled.pooledMachines).toEqual(["Laptop"]);
    expect(pooled.waitingMachines).toEqual(["Mini"]);
    expect(pooled.sources.map((s) => s.id)).toEqual(["claude", "codex", "futurecli"]);
    const claude = pooled.sources.find((s) => s.id === "claude")!;
    const codex = pooled.sources.find((s) => s.id === "codex")!;
    expect(claude.since).toBe("2026-08-17");
    expect(claude.periods.today.tokens).toEqual({ total: 2_000, cached: 1_400, output: 200 });
    expect(claude.periods.all.tokens.total).toBe(22_000);
    // All-time weekly bars align across every CLI back to Laptop's oldest week (6 weeks).
    expect(claude.periods.all.bars).toHaveLength(6);
    expect(codex.periods.all.bars).toHaveLength(6);
    expect(codex.periods.week.tokens.total).toBe(4_000);
    expect(claude.lastAt).toBe("2026-09-26T20:30:00.000Z");

    // Local ledger on disk stayed strictly Desktop's own counts; toggling pooling off returns to 550.
    const saved = JSON.parse(fs.readFileSync(ledger, "utf8"));
    expect(saved.days.codex).toEqual({});
    expect(saved.days.claude["2026-08-17"]).toBeUndefined();
    expect(saved.days.claude["2026-09-26"]["claude-opus-5-5"].total).toBe(550);
    const localAgain = await scanner.scan();
    expect(localAgain.sources.map((s) => s.id)).toEqual(["claude"]);
    expect(localAgain.sources[0].periods.all.tokens.total).toBe(550);

    // A CLI can't be called `__proto__`; a model can be called anything, and counts like any other
    // without touching what every object inherits (3.22.0 added to `Object.prototype.toString`,
    // and the total came out NaN).
    const hostile = JSON.parse(
      '{"__proto__":{"2026-09-26":{"x":{"total":99,"cached":0,"output":0}}},"claude":{"2026-09-26":{"constructor":{"total":99,"cached":0,"output":0},"toString":{"total":5,"cached":1,"output":1},"hasOwnProperty":{"total":7,"cached":0,"output":0},"__proto__":{"total":11,"cached":0,"output":0}}}}',
    );
    const merged = mergeUsageDays({ claude: { "2026-09-26": { toString: { total: 1, cached: 0, output: 0 } } } }, [hostile, hostile]);
    expect(Object.keys(merged)).toEqual(["claude"]);
    const day = merged.claude["2026-09-26"];
    expect(Object.keys(day).sort()).toEqual(["__proto__", "constructor", "hasOwnProperty", "toString"]);
    expect(day.toString).toEqual({ total: 11, cached: 2, output: 2 });
    expect(day.constructor).toEqual({ total: 198, cached: 0, output: 0 });
    expect(Object.getOwnPropertyDescriptor(day, "__proto__")?.value).toEqual({ total: 22, cached: 0, output: 0 });
    expect((Object.prototype.toString as unknown as { total?: number }).total).toBeUndefined();
    expect(({} as { x?: unknown }).x).toBeUndefined();
    const pooledHostile = await scanner.scanPooled({ peers: [{ name: "Laptop", days: hostile }] });
    const models = pooledHostile.sources.find((source) => source.id === "claude")!.periods.today;
    expect(Number.isFinite(models.tokens.total)).toBe(true);
    expect(models.tokens.total).toBe(550 + 99 + 5 + 7 + 11);
    expect(models.models.map((row) => row.model).sort()).toEqual(["__proto__", "claude-opus-5-5", "constructor", "hasOwnProperty", "toString"]);
  });
});
