import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { arrivalIn, type Arrival } from "../../../src/core/arrivals.js";
import { seedEngines } from "../../../src/core/engines.js";
import { answerTo, asksFor, lastReplyIn, turnFor, turnThatTook, type LogRow } from "../../../src/core/replies.js";
import type { DeskHost, TeamService } from "../../../src/core/team-service.js";
import type { ProgramStatus, TerminalLook } from "../../../src/shared/terminal-look.js";
import { setup } from "./service-harness.js";

// Claude Code, Codex and Antigravity CLI behind the service harness. Every terminal that runs one
// has a model of it (e2e/standins/cli-model.cjs), and the host answers from the models what the
// real one reads off the screen and out of the logs, with the app's own readers. The clock is the
// test's: nothing here moves without it.

export type CliKind = "claude" | "codex" | "agy";
type How = "idle" | "mid-turn" | "after-turn" | "approval" | "question" | "shell" | "compacting" | "lost";

/** What a message makes the CLI do: commands to run next, and words for the turn's answer. One that begins a turn can bring its steps. */
export interface Reply {
  run?: string[];
  say?: string;
  steps?: number | string[];
}

export interface CliOptions {
  look: CliKind;
  cols?: number;
  rows?: number;
  now?: () => number;
  cwd?: string;
  home?: string;
  session?: string;
  /** Steps of a turn, of which the last writes the answer (3 when left out), or the commands before that one. */
  steps?: number | string[];
  /** The answer. */
  say?: string;
  reply?: (text: string, how: How) => Reply | undefined;
  /** Antigravity's setting queuedMessages is send-immediately. */
  sendNow?: boolean;
  /** The terminal told Codex its colours when it started, as VibeForge's window does: its box has no rules then. */
  colours?: boolean;
  /** Antigravity approval wording variant ("run-this-command" renders "Run this command." / "1. Yes, run this command" and wraps options on narrow panes). */
  approvalStyle?: "default" | "run-this-command";
  /** Optional check controlling whether pressing R on Codex's conversation-lock screen clears the lock. */
  canUnlock?: () => boolean;
  onLog?: (row: LogRow) => void;
  /** What it says about itself, as the pairs of an OSC 7501 report. */
  onStatus?: (pairs: string) => void;
}

/** One CLI (e2e/standins/cli-model.cjs). */
export interface Cli {
  /** Bytes a terminal writes into it. */
  key(bytes: string): void;
  /** The running step ends: its command printed `out`, or the answer is written and the turn is over. */
  step(out?: string): void;
  /** Something else takes the input box's place; null puts the box back. */
  show(prompt: "approval" | "question" | "trust" | "transcript" | "locked" | null, command?: string): void;
  compact(on: boolean): void;
  /** So many commands run on by themselves. */
  background(count: number): void;
  /** A person typed this and hasn't sent it. */
  draft(text: string): void;
  /** Esc in the middle of a turn. */
  interrupt(): void;
  resize(cols: number, rows: number): void;
  /** The screen as the terminal host hands it over. */
  screen(): Pick<TerminalLook, "rows" | "solid" | "cursor">;
  /** The screen as the CLI paints it: with the blanks it writes, and the codes around faint text. */
  paint(): { rows: string[]; cursor: TerminalLook["cursor"] };
  readonly state: { working: boolean; prompt: string | null; turns: number; step: number; command: string | null; compacting: boolean; held: string[] };
  /** Every message that reached it, or that something else swallowed, and how. */
  readonly received: ReadonlyArray<{ text: string; how: How; at: number }>;
}

interface Records {
  report(pairs: string, by: number | null): void;
  current(): ProgramStatus | null;
}

const require = createRequire(import.meta.url);
export const { createCli, sessionLog, promptIn, askedIn } = require("../../../e2e/standins/cli-model.cjs") as {
  createCli: (options: CliOptions) => Cli;
  /** Where the CLI keeps the log of a session. */
  sessionLog: (look: CliKind, session: { home: string; cwd: string; session: string; at: number }) => string;
  /** The message a CLI is started with. */
  promptIn: (look: CliKind, argv: readonly string[]) => string | undefined;
  /** What a message from VibeForge says to answer it with. */
  askedIn: (text: string) => { id: string; from: string };
};
const { StatusRecords } = require("../../../electron/program-status.cjs") as { StatusRecords: new () => Records };

const KINDS: readonly CliKind[] = ["claude", "codex", "agy"];
/** As the app: a log changed this long before a message may still be the session it lands in. */
const RECENT_MS = 10 * 60 * 1000;
/** As the terminal host: this many changed rows are work, and this many looks without one are quiet. */
const WORK_ROWS = 3;
const QUIET_TICKS = 3;
/** As the service: how often it looks which session each CLI is in. */
const SESSIONS_MS = 8000;

/** A session log, which outlives its CLI and VibeForge. */
interface Log {
  kind: CliKind;
  cwd: string;
  session: string;
  file: string;
  rows: LogRow[];
  mtimeMs: number;
}

interface Terminal {
  kind: CliKind;
  session: string;
  cli: Cli;
  records: Records;
  /** The rows at the last look, and what came of the looks so far. */
  seen: string[] | null;
  changes: number;
  still: number;
  working: boolean;
}

/** An answer the service waits for. */
interface Watch {
  asked: Parameters<NonNullable<DeskHost["watchReply"]>>[0];
  began: number;
  /** With `exact`, the log the words were first seen in. */
  log?: Log;
  done: (reply: string | null) => void;
}

/** A clock the test moves. A world and the one after its restart share it. */
export function fakeClock(from = "2026-10-01T09:00:00Z") {
  let at = Date.parse(from);
  return {
    now: () => new Date(at),
    pass(ms: number) {
      at += ms;
    },
  };
}

export interface WorldOptions {
  clock?: ReturnType<typeof fakeClock>;
  /** What another world left: VibeForge's folders, the workspace's, and the CLIs' logs. `restart` passes them on. */
  configRoot?: string;
  dataRoot?: string;
  place?: string;
  logs?: Log[];
  appStartedAt?: Date;
  /** When true, resuming a Codex session ID that is already open in another live Codex terminal shows Codex's TUI conversation lock screen. */
  enforceSessionLocks?: boolean;
  /** Default per-CLI stand-in options applied to terminals opened in this world (and preserved across restart/crash). */
  cli?: Partial<Record<CliKind, Partial<Pick<CliOptions, "approvalStyle" | "colours" | "sendNow">>>>;
}

export type StartOptions = Omit<Partial<CliOptions>, "look" | "now" | "cwd" | "home" | "onLog" | "onStatus"> & {
  /** Typed into a shell by a person, instead of a pane of its own. */
  shell?: boolean;
  /** Start directly on Codex's conversation-lock TUI screen. */
  locked?: boolean;
  /** Suppress OSC 7501 status reports on this terminal (as when a CLI says nothing about itself). */
  muteStatus?: boolean;
  /** More for startEngine or startShell: a first prompt, the pane or the run it goes on from. */
  open?: Partial<Parameters<TeamService["startEngine"]>[0]>;
};

let sessions = 0;
let spawns = 0;
const flush = () => new Promise((resolve) => setImmediate(resolve));
/** As the terminal host cleans what it pastes. */
const pasted = (text: string) => `\x1b[200~${text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")}\x1b[201~`;

/** VibeForge with coding CLIs that take typing in the middle of a turn. */
export function fakeClis(opts: WorldOptions = {}) {
  const clock = opts.clock ?? fakeClock();
  const nowMs = () => clock.now().getTime();
  const logs = opts.logs ?? [];
  const base = setup({ configRoot: opts.configRoot, dataRoot: opts.dataRoot, appStartedAt: opts.appStartedAt ?? clock.now(), now: clock.now });
  const { svc, host, home } = base;
  const place = opts.place ?? base.place;
  const terminals = new Map<string, Terminal>();
  const watches = new Set<Watch>();

  const engines = path.join(base.configRoot, "engines.json");
  const others = JSON.parse(fs.readFileSync(engines, "utf8")).engines as unknown[];
  fs.writeFileSync(engines, JSON.stringify({ engines: [...others, ...seedEngines().filter(({ id }) => KINDS.some((kind) => kind === id))] }));
  const workspace = svc.addWorkspace(place).workspaces.find((item) => item.path === place)!;

  // ---------------------------------------------------------------- terminals

  /** What the next CLI is to be like; one the service starts by itself is a plain one. */
  let next: StartOptions = {};

  /** A CLI has started in a terminal. */
  function open(ptyId: string, kind: CliKind, cwd: string, argv: readonly string[]): Terminal {
    // One that goes on with an earlier session, the newest or the one it names, writes on in its log.
    const newest = argv.includes("--continue") || argv.includes("--last");
    const names = (session: string) => argv.some((arg, i) => arg === session && /^(?:--resume|resume|--conversation)$/.test(argv[i - 1] ?? ""));
    const earlier = logs
      .filter((log) => log.kind === kind && log.cwd === cwd && (newest || names(log.session)))
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
      .at(-1);
    const session = earlier?.session ?? next.session ?? `${String(++sessions).padStart(8, "0")}-7a41-4b6e-9c08-5d2f6a7b8c90`;
    const log = earlier ?? { kind, cwd, session, file: sessionLog(kind, { home, cwd, session, at: nowMs() }), rows: [], mtimeMs: 0 };
    const records = new StatusRecords();
    const { locked: forceLocked, muteStatus, ...cliOpts } = next;
    const hasConcurrentCodexOwner = () =>
      kind === "codex" &&
      [...terminals.entries()].some(([otherPty, other]) => otherPty !== ptyId && other.kind === "codex" && other.session === session);
    const startsLocked = kind === "codex" && (Boolean(forceLocked) || (Boolean(opts.enforceSessionLocks) && hasConcurrentCodexOwner()));
    const cli = createCli({
      ...opts.cli?.[kind],
      ...cliOpts,
      look: kind,
      now: nowMs,
      cwd,
      home,
      session,
      canUnlock: cliOpts.canUnlock ?? (() => !hasConcurrentCodexOwner()),
      onLog(row) {
        if (!logs.includes(log)) logs.push(log);
        log.rows.push(row);
        log.mtimeMs = nowMs();
      },
      onStatus(pairs) {
        if (muteStatus) return;
        records.report(pairs, null);
        svc.onPtyStatus(ptyId, records.current());
      },
    });
    next = {};
    const terminal: Terminal = { kind, session, cli, records, seen: [], changes: 0, still: 0, working: false };
    terminals.set(ptyId, terminal);
    if (startsLocked) {
      cli.show("locked");
      return terminal;
    }
    const prompt = promptIn(kind, argv);
    if (prompt) {
      cli.key(pasted(prompt));
      cli.key("\r");
    }
    return terminal;
  }

  const spawnIn = host.spawn.bind(host);
  host.spawn = async (request) => {
    // As the real ids, none comes back in the world after a restart.
    const spawned = { ...(await spawnIn(request)), ptyId: `pty-${++spawns}`, ptyToken: `token-${spawns}` };
    const kind = KINDS.find((id) => id === path.basename(request.argv[0]));
    if (kind) open(spawned.ptyId, kind, request.cwd, request.argv.slice(1));
    return spawned;
  };
  const resolveBin = host.resolveBin.bind(host);
  host.resolveBin = (bin) => (KINDS.some((kind) => kind === bin) ? `/usr/bin/${bin}` : resolveBin(bin));
  const killIn = host.kill.bind(host);
  host.kill = async (ptyId) => {
    terminals.delete(ptyId);
    await killIn(ptyId);
  };
  const exit: typeof base.exit = (ptyId, code) => {
    terminals.delete(ptyId);
    return base.exit(ptyId, code);
  };

  // ---------------------------------------------------------------- what the host is asked

  const sendIn = host.send.bind(host);
  host.send = async (ptyId, text, enter) => {
    await sendIn(ptyId, text, enter);
    const cli = terminals.get(ptyId)?.cli;
    cli?.key(pasted(text));
    if (enter !== false) cli?.key("\r");
  };
  host.write = async (ptyId, data) => terminals.get(ptyId)?.cli.key(data);
  host.ready = async () => true;
  host.screen = async (ptyId) => (terminals.get(ptyId)?.cli.screen().rows ?? []).join("\n").trimEnd();
  host.look = async (ptyId) => {
    const terminal = terminals.get(ptyId);
    return terminal ? { ...terminal.cli.screen(), ready: true, status: terminal.records.current() } : null;
  };
  host.press = async (ptyId, key, rows, menu) => {
    const terminal = terminals.get(ptyId);
    const wanted = rows.map((row) => row.trimEnd());
    if (!terminal || !wanted.some(Boolean) || (!menu && terminal.records.current()?.state === "blocked")) return false;
    const { rows: shown, cursor } = terminal.cli.screen();
    const there = shown.some((_, at) => (menu || (at <= cursor.row && cursor.row < at + wanted.length)) && wanted.every((row, i) => row === shown[at + i]?.trimEnd()));
    if (there) terminal.cli.key(key);
    return there;
  };
  host.foreground = async (ptyId) => {
    const kind = terminals.get(ptyId)?.kind;
    return { known: true, argv: kind ? [kind] : null, cwd: kind ? (svc.live.get(ptyId)?.cwd ?? null) : null };
  };

  const logsOf = ({ kind, cwd, since }: { kind: string; cwd: string; since: number }) => logs.filter((log) => log.kind === kind && log.cwd === cwd && log.mtimeMs >= since - RECENT_MS);
  host.sessionLogs = async (of) => (of.kind === "agy" ? [] : logsOf(of).map(({ file, mtimeMs }) => ({ file, mtimeMs })));
  host.arrived = async (of) => {
    const found = logsOf(of).map((log): Arrival | null => arrivalIn(of.kind, log.rows, of.find, of.since));
    return found.find((arrival) => arrival === "taken") ?? found.find(Boolean) ?? null;
  };
  host.turnOf = async (asked) => {
    const found = logsOf(asked).map((log) => turnThatTook(asked.kind, log.rows, [], asked.since, asked.words));
    return found.find((turn) => turn?.reply) ?? found.find(Boolean) ?? null;
  };
  host.lastReply = async (asked) => {
    const { kind, words = "", of } = asked;
    const newest = logsOf(asked).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const log = of?.session ? newest.find(({ session }) => session === of.session) : newest.find(({ rows }) => !of?.words || rows.some((row) => asksFor(kind, row, of.words!)));
    return log ? lastReplyIn(kind, log.rows, [], words, undefined, of?.at) : null;
  };
  host.watchReply = (asked) =>
    new Promise((resolve) => {
      const watch: Watch = {
        asked,
        began: nowMs(),
        done(reply) {
          watches.delete(watch);
          resolve(reply);
        },
      };
      watches.add(watch);
      asked.signal.addEventListener("abort", () => watch.done(null), { once: true });
    });

  /** One look for an answer, by the rules of watchReply in electron/replies.ts. */
  function lookFor(watch: Watch): void {
    const { kind, since, words, exact } = watch.asked;
    const found = logsOf(watch.asked);
    if (exact) {
      // The log of the one who asked has the words later, too: in the answer it gets.
      watch.log ??= found.find((log) => answerTo(kind, log.rows, [], since, words).matched);
      const { reply } = answerTo(kind, watch.log?.rows ?? [], [], since, words);
      if (reply) watch.done(reply);
      return;
    }
    const turns = found.map((log) => turnFor(kind, log.rows, [], since, words));
    const matched = turns.filter((turn) => turn.matched);
    // The words aren't in any log: after a while the only turn there is will do.
    const only = !matched.length && nowMs() - watch.began > 8000 ? turns.filter((turn) => turn.prompted) : [];
    const answered = [...matched, ...(only.length === 1 ? only : [])].find(({ reply }) => reply !== null);
    if (answered) watch.done(answered.reply);
  }

  // ---------------------------------------------------------------- time

  /** The terminal host's look at a screen, once a second: whether the CLI works or is quiet. */
  function watchScreen(ptyId: string, terminal: Terminal): void {
    const { rows } = terminal.cli.screen();
    const changed = terminal.seen ? rows.filter((row, i) => row !== terminal.seen![i]).length : 0;
    terminal.seen = rows;
    terminal.still = changed ? 0 : terminal.still + 1;
    terminal.changes = terminal.still < QUIET_TICKS ? terminal.changes + changed : 0;
    const working = terminal.working ? terminal.still < QUIET_TICKS : terminal.changes >= WORK_ROWS;
    if (working === terminal.working) return;
    terminal.working = working;
    svc.onPtyActivity(ptyId, working);
  }

  /** What a CLI said about itself before the service knew its terminal. */
  function tellStatus(ptyId: string, { records }: Terminal): void {
    if (svc.live.get(ptyId)?.status === undefined) svc.onPtyStatus(ptyId, records.current());
  }

  let looked = nowMs();
  /** Time goes by, a second at a time: screens and logs are looked at, and messages delivered. */
  async function pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= 1000) {
      clock.pass(Math.min(left, 1000));
      if (nowMs() - looked >= SESSIONS_MS) {
        looked = nowMs();
        await svc.lookForSessions();
      }
      for (const [ptyId, terminal] of terminals) {
        tellStatus(ptyId, terminal);
        watchScreen(ptyId, terminal);
      }
      for (const watch of [...watches]) lookFor(watch);
      await flush();
      // The clock of the messages stands still while nothing is on its way (see MessageDesk.pump).
      if (svc["messages"]["timer"]) await svc.pumpMessages();
      await flush();
    }
  }

  // ---------------------------------------------------------------- what a test does

  /** Opens a CLI, one at a time. It takes a few seconds until VibeForge writes to it. */
  async function start(kind: CliKind, { shell, open: more, ...options }: StartOptions = {}): Promise<{ pty: string; cli: Cli }> {
    next = options;
    let pty: string;
    if (shell) {
      ({ ptyId: pty } = await svc.startShell({ workspaceId: workspace.id, ...more }));
      const cwd = svc.live.get(pty)!.cwd;
      open(pty, kind, cwd, []);
      svc.onPtyProgram(pty, [kind], cwd);
    } else ({ ptyId: pty } = await svc.startEngine({ workspaceId: workspace.id, engineId: kind, ...more }));
    const terminal = terminals.get(pty)!;
    tellStatus(pty, terminal);
    return { pty, cli: terminal.cli };
  }

  /** A person types in a terminal. */
  function type(pty: string, keys: string): void {
    svc.onHumanInput(pty, keys);
    terminals.get(pty)?.cli.key(keys);
  }

  /** The CLI ends: its pane closes, or its shell is back at the prompt. */
  async function quit(pty: string): Promise<void> {
    if (svc.live.get(pty)?.kind !== "shell") return exit(pty);
    terminals.delete(pty);
    svc.onPtyProgram(pty, null);
  }

  /** VibeForge closes, which ends every CLI, and is opened again after a while: a new world with what was saved. Its CLIs are the test's to start. */
  async function restart(away = 60_000): Promise<World> {
    await svc.lookForSessions();
    svc.prepareShutdown();
    for (const pty of [...svc.live.keys()]) await exit(pty);
    await svc.close();
    clock.pass(away);
    return fakeClis({ clock, logs, place, configRoot: base.configRoot, dataRoot: base.dataRoot, enforceSessionLocks: opts.enforceSessionLocks, cli: opts.cli });
  }

  /** VibeForge is killed this moment, and its CLIs with it, and is opened again after a while: the new world has what was on disk. */
  async function crash(away = 60_000): Promise<World> {
    const kept = `${base.dataRoot}-kept`;
    fs.cpSync(base.dataRoot, kept, { recursive: true });
    terminals.clear();
    await svc.close();
    fs.rmSync(base.dataRoot, { recursive: true, force: true });
    fs.renameSync(kept, base.dataRoot);
    clock.pass(away);
    return fakeClis({ clock, logs, place, configRoot: base.configRoot, dataRoot: base.dataRoot, enforceSessionLocks: opts.enforceSessionLocks, cli: opts.cli });
  }

  /** The CLI in a terminal, also one that the service started by itself. */
  const cliOf = (pty: string): Cli => terminals.get(pty)!.cli;
  /** The underlying CLI conversation/session UUID attached to a live terminal. */
  const sessionOf = (pty: string): string | undefined => terminals.get(pty)?.session;
  /** Programmatically configure options (e.g. `approvalStyle`, `muteStatus`, `locked`, `cols`) for the next CLI spawned by the service. */
  const prepareNext = (options: Omit<StartOptions, "shell" | "open">): void => {
    next = options;
  };

  return { ctx: { ...base, place, exit }, clock, workspace, start, cliOf, sessionOf, prepareNext, logs, type, pass, quit, restart, crash };
}

export type World = ReturnType<typeof fakeClis>;
