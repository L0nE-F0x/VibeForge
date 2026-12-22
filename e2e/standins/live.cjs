#!/usr/bin/env node
// A stand-in CLI that takes typing while it works, as Claude Code, Codex and Antigravity CLI do:
// cli-model.cjs in a real terminal. The driver installs it instead of standin.cjs for a stand-in
// whose script has "live" (e2e/driver/app.ts). It runs the same way,
//
//   node live.cjs <name> <folder> <the CLI's own arguments...>
//
// and <folder>/<name>.json steers it:
//
//   {
//     "plans": [...],
//     "live": {
//       "look": "claude", "steps": 3, "say": "Done.", "stepMs": 1000, "gates": ["name"], "sendNow": false,
//       "replies": [{ "match": "regex", "say": "...", "run": ["vibeforge tell {from} --re {id} \"yes\""], "steps": 2, "gates": ["name"] }],
//       "prompts": [{ "turn": 1, "step": 2, "show": "approval", "gate": "name" }],
//       "compactions": [{ "turn": 1, "step": 2, "gate": "name" }],
//       "background": { "turn": 1, "count": 1, "gate": "name" }
//     }
//   }
//
// A headless planning call is answered by standin.cjs, from "plans". Every other start is a CLI at
// its prompt: a turn begins with the message in its arguments, or with one that is typed. It has
// `steps` steps, the last of which writes the answer `say` (or `steps` lists the commands before
// it, only shown). Each takes `stepMs`, or as long as its gate is closed: `gates` names one per
// step, and the test opens it (<folder>/gates/<gate>) once <gate>.waiting is there.
//
// The first of `replies` whose `match` finds a message adds its `say` to the answer and really runs
// its `run` commands next, one step each, with the message's id and what to type to answer it in
// place of {id} and {from}. A message that begins a turn can bring its own `steps` and `gates`.
//
// Turns and steps count from 1, `turn` is 1 when left out, and step 0 is the time after a turn
// (turn 0: before the first). A prompt closes when its gate opens or a key answers it. A compaction
// ends with its gate, or after `stepMs`. The background commands begin with their turn and end with
// their gate.
//
// Its session log goes where the real CLI keeps its own, in the home it was started with. In
// <folder>/<name>.calls.jsonl it leaves a line for its start (mode "live"), for each message with
// how it arrived ("message"), and for each command it ran ("run").

const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { askedIn, createCli, promptIn, sessionLog } = require("./cli-model.cjs");

/** How long a program waits for the terminal's word that it reads status reports. An answer after 9 s was too late for Claude Code. */
const ASK_MS = 5000;
/** A second Ctrl+C this soon after the first one ends the program. */
const TWICE_MS = 2000;
const STATUS_ASK = "\x1b]7501;?\x1b\\";
/** Codex asks for the terminal's colours before it draws anything, and does without them after this long. */
const COLOURS_MS = 250;
const COLOURS_ASK = "\x1b]10;?\x1b\\\x1b]11;?\x1b\\";
const COLOURS = /\x1b\]11;rgb:/;

const [name, folder, ...argv] = process.argv.slice(2);
if (!name || !folder) {
  process.stderr.write("usage: live.cjs <name> <folder> [args...]\n");
  process.exit(2);
}

function log(entry) {
  fs.appendFileSync(path.join(folder, `${name}.calls.jsonl`), `${JSON.stringify({ name, cwd: process.cwd(), argv, ...entry })}\n`);
}

if (argv.includes("--print") || argv.includes("-p")) require("./standin.cjs");
else if (argv.includes("exec")) planAsCodex();
else live(JSON.parse(fs.readFileSync(path.join(folder, `${name}.json`), "utf8")).live ?? {});

/** Codex plans with `codex exec --json ... -- <text>`: standin.cjs picks the plan, and it goes out as Codex's events. */
function planAsCodex() {
  const dash = argv.indexOf("--");
  const flags = argv.slice(0, dash < 0 ? -1 : dash);
  const { stdout } = spawnSync(process.execPath, [path.join(__dirname, "standin.cjs"), name, folder, ...flags, "-p", "--", argv.at(-1)], { encoding: "utf8" });
  const { structured_output: plan, session_id } = JSON.parse(stdout);
  const events = [
    { type: "thread.started", thread_id: session_id },
    { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(plan) } },
    { type: "turn.completed", usage: {} },
  ];
  for (const event of events) process.stdout.write(`${JSON.stringify(event)}\n`);
}

/** Antigravity's list of the last conversation in each folder. */
function rememberConversation(session) {
  const file = path.join(os.homedir(), ".gemini", "antigravity-cli", "cache", "last_conversations.json");
  const known = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...known, [process.cwd()]: session }));
}

/** What the terminal sent until it told its colours, or the time was up. */
function askColours() {
  return new Promise((resolve) => {
    let heard = "";
    const stop = () => {
      clearTimeout(timer);
      process.stdin.off("data", hear);
      resolve(heard);
    };
    const hear = (data) => {
      heard += data;
      if (COLOURS.test(heard)) stop();
    };
    const timer = setTimeout(stop, COLOURS_MS);
    process.stdin.on("data", hear);
    process.stdout.write(COLOURS_ASK);
  });
}

async function live({ look = "claude", steps, say, stepMs = 1000, gates = [], sendNow, replies = [], prompts = [], compactions = [], background }) {
  if (os.homedir() === os.userInfo().homedir) {
    process.stderr.write("live.cjs writes session logs into its home, so it needs a scratch one.\n");
    process.exit(2);
  }
  const write = (text) => process.stdout.write(text);
  process.stdin.setRawMode?.(true);
  process.stdin.setEncoding("utf8");
  write("\x1b[?2004h");
  const early = look === "codex" ? await askColours() : "";
  const started = Date.now();
  const session = randomUUID();
  const file = sessionLog(look, { home: os.homedir(), cwd: process.cwd(), session, at: started });

  // ---------------------------------------------------------------- the model's log, status and answers

  function onLog(row) {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (look === "agy") rememberConversation(session);
    }
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  }

  // Codex reports in any terminal, the others only in one that said it reads the reports.
  let reports = look === "codex";
  let status = "";
  function onStatus(pairs) {
    status = pairs;
    if (reports) write(`\x1b]7501;${pairs}\x1b\\`);
  }

  /** Commands to really run, from `replies`. */
  const own = new Set();
  /** The gates of the steps to come. */
  let ahead = [];
  function reply(text, how) {
    const found = replies.find(({ match }) => !match || new RegExp(match, "i").test(text));
    if (how !== "mid-turn") ahead = [...(found?.gates ?? gates)];
    const { id, from } = askedIn(text);
    const run = (found?.run ?? []).map((command) => command.replaceAll("{id}", id).replaceAll("{from}", from));
    for (const command of run) own.add(command);
    return { ...found, run };
  }

  const cli = createCli({ look, cols: process.stdout.columns, rows: process.stdout.rows, cwd: process.cwd(), home: os.homedir(), session, steps, say, sendNow, colours: COLOURS.test(early), reply, onLog, onStatus });

  let noted = 0;
  /** Each message that reached the model since the last time, into the calls. */
  function note() {
    for (const { at, ...message } of cli.received.slice(noted)) log({ mode: "message", ...message, at: new Date(at).toISOString() });
    noted = cli.received.length;
  }

  // ---------------------------------------------------------------- the screen

  let drawn = [];
  let cursorAt = "";
  /** Draws the rows that changed, as one frame. */
  function paint() {
    const { rows, cursor } = cli.paint();
    const changed = rows.flatMap((row, i) => (row === drawn[i] ? [] : `\x1b[${i + 1};1H\x1b[K${row}`)).join("");
    const at = `\x1b[${cursor.row + 1};${cursor.col + 1}H`;
    if (changed || at !== cursorAt) write(`\x1b[?2026h${changed}${at}\x1b[?2026l`);
    drawn = rows;
    cursorAt = at;
  }

  // ---------------------------------------------------------------- the script

  const reached = new Set();
  /** Whether the test has opened a gate. The first look says that the CLI has come to it. */
  function opened(gate) {
    const gateFile = path.join(folder, "gates", gate);
    if (!reached.has(gate)) {
      reached.add(gate);
      fs.mkdirSync(path.dirname(gateFile), { recursive: true });
      fs.writeFileSync(`${gateFile}.waiting`, "");
    }
    return fs.existsSync(gateFile);
  }

  /** What is open until its gate or its time: a prompt, a compaction, background commands. */
  let open = [];
  let place = "";
  let since = started;
  let gate;
  /** The command that really runs: `out` is there once it is done. */
  let running = null;

  function runNow(command) {
    const child = spawn(command, { shell: true, stdio: ["ignore", "pipe", "pipe"] });
    const run = { child, output: "" };
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (part) => {
        run.output += part;
      });
    }
    child.on("close", (code) => {
      run.out = run.output.trimEnd() || "(no output)";
      log({ mode: "run", command, code, output: run.output });
    });
    return run;
  }

  /** A step began, or a turn is over: what the script has for this moment. */
  function arrive({ turns, step, command }) {
    if (running && running.out === undefined) running.child.kill();
    running = null;
    since = Date.now();
    // A turn that a background command starts has no message, and so no gates.
    if (!step) ahead = [];
    gate = step && !own.has(command) ? ahead.shift() : undefined;
    const now = ({ turn = 1, step: at = 1 }) => turn === turns && at === step;
    for (const { show, gate: until } of prompts.filter(now)) {
      cli.show(show);
      if (until) open.push({ gate: until, close: () => cli.state.prompt === show && cli.show(null) });
    }
    for (const { gate: until } of compactions.filter(now)) {
      cli.compact(true);
      open.push({ gate: until, since, compaction: true, close: () => cli.compact(false) });
    }
    if (background && now({ turn: background.turn })) {
      cli.background(background.count ?? 1);
      if (background.gate) open.push({ gate: background.gate, close: () => cli.background(0) });
    }
  }

  /** What the running step printed, once it is over. */
  function outcome({ command }) {
    if (own.has(command)) {
      running ??= runNow(command);
      return running.out;
    }
    return (gate ? opened(gate) : Date.now() - since >= stepMs) ? "ok" : undefined;
  }

  let first = promptIn(look, argv);

  function tick() {
    const { state } = cli;
    if (`${state.turns}.${state.step}` !== place) {
      place = `${state.turns}.${state.step}`;
      arrive(state);
    }
    if (first && !cli.state.prompt) {
      cli.key(`\x1b[200~${first}\x1b[201~`);
      cli.key("\r");
      first = undefined;
    }
    // One that was typed (/compact) has nobody else to end it.
    if (cli.state.compacting && !open.some(({ compaction }) => compaction)) open.push({ since: Date.now(), compaction: true, close: () => cli.compact(false) });
    // Drawn before a gate says that this moment is there.
    note();
    paint();
    const over = open.filter((item) => (item.gate ? opened(item.gate) : Date.now() - item.since >= stepMs));
    open = open.filter((item) => !over.includes(item));
    for (const { close } of over) close();
    const { step, prompt, compacting } = cli.state;
    if (compacting || prompt === "approval" || prompt === "question") since = Date.now();
    else if (step && `${cli.state.turns}.${step}` === place) {
      const out = outcome(cli.state);
      if (out !== undefined) cli.step(out);
    }
  }

  // ---------------------------------------------------------------- the terminal

  /** @param {number} code @param {string} [why] */
  function leave(code, why) {
    running?.child.kill();
    if (look === "claude") onStatus("state=clear");
    write(`\x1b[?2004l${look === "codex" ? "\x1b[?1049l" : `\x1b[${process.stdout.rows};1H`}\r\n${why ? `${why.replaceAll("\n", "\r\n")}\r\n` : ""}`);
    log(why ? { mode: "failed", why } : { mode: "done" });
    process.exit(code);
  }

  let heard = "";
  let stopped = 0;
  function onData(data) {
    if (!reports && Date.now() - started < ASK_MS) {
      heard += data;
      reports = heard.includes(STATUS_ASK);
      if (reports) onStatus(status);
    }
    for (const _ of data.matchAll(/\x03/g)) {
      if (Date.now() - stopped < TWICE_MS) leave(0);
      stopped = Date.now();
    }
    cli.key(data);
    note();
    paint();
  }

  // What nobody has seen a CLI do makes the model throw: the test has to say so, not hang.
  process.on("uncaughtException", (error) => leave(1, String(error.stack)));
  log({ mode: "live", session });
  write(`${look === "codex" ? "\x1b[?1049h" : ""}\x1b[2J${reports ? "" : STATUS_ASK}`);
  process.stdout.on("resize", () => {
    cli.resize(process.stdout.columns, process.stdout.rows);
    drawn = [];
    write("\x1b[2J");
    paint();
  });
  process.stdin.on("data", onData);
  process.stdin.on("end", () => process.exit(0));
  if (early) onData(early);
  tick();
  setInterval(tick, 50);
}
