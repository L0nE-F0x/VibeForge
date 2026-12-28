"use strict";

// How Claude Code, Codex and Antigravity CLI take typing, above all in the middle of a turn: one
// model for every test, without a terminal, timers or files. live.cjs runs it in a real terminal,
// tests/unit/fixtures/fake-clis.ts puts it behind a service test.
//
// Screens, wording and log rows are the ones Claude Code 2.1.354, Codex 0.178.0 and Antigravity
// CLI 1.5.32 showed when they were tried on 2026-12-22, most of them in a terminal of 120 by 40.
// Where nobody saw what a CLI does, the model throws or its comment says "not seen". Every
// character counts as one column.

/**
 * @typedef {"claude" | "codex" | "agy"} Look
 * @typedef {"approval" | "question" | "trust" | "transcript" | "locked"} Prompt
 *
 * Where a message ended up. "lost": a view or a command that isn't played here swallowed it.
 * @typedef {"idle" | "mid-turn" | "after-turn" | "approval" | "question" | "shell" | "compacting" | "lost"} How
 * @typedef {{ text: string, how: How, at: number }} Received
 *
 * What a message makes the CLI do: commands it runs next, and words for the turn's answer. One that
 * begins a turn can also give the turn's steps: how many (the last one writes the answer), or its commands.
 * @typedef {{ run?: string[], say?: string, steps?: number | string[] }} Reply
 *
 * A stretch of the input box. `label` is what the box shows instead of a long paste.
 * @typedef {{ text: string, label?: string }} Piece
 * @typedef {{ text: string, pieces: Piece[], at: number, key: string, handed: boolean, counted?: boolean, uuid?: string, delivery?: string }} Message
 * @typedef {{ kind: "tool", command: string, title: string, state: "running" | "waiting" | "done" | "stopped" | "background", began: number, out: string, id: string }} Tool
 */

/**
 * One CLI. Bytes go in with `key`, the test ends each step of a turn with `step`, and `screen` is
 * what VibeForge would see of it.
 *
 * @param {{
 *   look: Look, cols?: number, rows?: number, now?: () => number,
 *   cwd?: string, home?: string, session?: string,
 *   steps?: number | string[], say?: string,
 *   reply?: (text: string, how: How) => Reply | undefined,
 *   sendNow?: boolean, colours?: boolean,
 *   onLog?: (row: Record<string, unknown>) => void,
 *   onStatus?: (pairs: string) => void,
 * }} options `sendNow`: Antigravity's setting queuedMessages is send-immediately. `colours`: the terminal
 *   has told Codex its colours, as VibeForge's window does. Then its box is a tinted block without rules.
 */
function createCli(options) {
  const { look, now = Date.now, cwd = "/home/me/demo", home = "/home/me", session = "3f1d0c52-7a41-4b6e-9c08-5d2f6a7b8c90" } = options;
  const { steps = 3, say = "Done." } = options;
  let serial = 0;
  let watches = 0;
  let unread = "";
  let reported = "";
  /** @type {Received[]} */
  const received = [];
  const s = {
    now,
    cwd,
    session,
    folder: cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd,
    cols: options.cols ?? 120,
    rows: options.rows ?? 40,
    sendNow: options.sendNow ?? false,
    colours: options.colours ?? false,
    /** Ids shaped like the real ones, the same on every run. */
    id: () => `${session.slice(0, 24)}${String(++serial).padStart(12, "0")}`,
    opened: now(),
    /** The transcript, one entry per message, command, answer and so on. */
    blocks: [],
    /** @type {Piece[]} */
    box: [],
    shell: false,
    pastes: 0,
    /** Sent, but not with the agent yet. @type {Message[]} */
    held: [],
    turn: null,
    turns: 0,
    /** @type {{ began: number } | null} */
    compacting: null,
    /** Commands that run on by themselves. @type {Tool[]} */
    tasks: [],
    /** The last turn was stopped with Esc. */
    stopped: false,
    /** @type {Prompt | null} */
    prompt: null,
    /** Which of its answers is highlighted. */
    choice: 0,
    /** What the CLI says it is when nothing goes on: "done" until the next key. */
    rest: "idle",
    /** Optional explicit command string passed to show("approval", command). */
    askedCommand: null,
    /** Optional Antigravity approval wording variant ("run-this-command"). */
    approvalStyle: options.approvalStyle ?? "default",
  };
  const cli = { claude: claudeCode, codex, agy: antigravity }[look](s, (row) => options.onLog?.(row), options);

  // ---------------------------------------------------------------- typing

  /** What a terminal writes into the program: several keys in one call, or one key over several. */
  function key(bytes) {
    const { keys, rest } = keysIn(unread + bytes, bytes === "\x1b");
    unread = rest;
    if (keys.length) s.rest = "idle";
    for (const one of keys) {
      if (s.prompt) toPrompt(one);
      else if (one.paste !== undefined) paste(one.paste);
      else if (one.text !== undefined) type(one.text);
      else if (one.name === "newline") type("\n");
      else if (one.name === "backspace") rubOut();
      else if (one.name === "escape") stopOrLeave();
      else if (one.name === "enter" || (one.name === "alt+m" && look === "agy") || (one.name === "tab" && look === "codex" && (s.turn || s.compacting))) submit(one.name);
      tell();
    }
  }

  /** Letters go to the end of the box. "!" on an empty box starts shell mode. */
  function type(text) {
    const shell = text.startsWith("!") && !s.box.length && !s.shell;
    if (shell) s.shell = true;
    append(shell ? text.slice(1) : text);
  }

  function append(text) {
    const last = s.box.at(-1);
    if (last && !last.label) last.text += text;
    else if (text) s.box.push({ text });
  }

  function paste(text) {
    const label = cli.fold(text, s.pastes + 1);
    if (!label) return append(text);
    s.pastes += 1;
    s.box.push({ text, label });
  }

  /** One Backspace takes a folded paste away whole, and leaves shell mode on an empty box. */
  function rubOut() {
    const last = s.box.at(-1);
    if (!last) s.shell = false;
    else if (last.label || [...last.text].length === 1) s.box.pop();
    else last.text = [...last.text].slice(0, -1).join("");
  }

  /** Esc stops the turn, and leaves shell mode on an empty box. */
  function stopOrLeave() {
    if (s.turn) interrupt();
    else if (!s.box.length) s.shell = false;
  }

  /** Enter, Antigravity's Alt+M or Codex's Tab: what is in the box is sent, a draft and a paste as one. */
  function submit(name) {
    // Enter picks from the list of files, and nothing is sent.
    if (naming(s) && name === "enter") {
      const last = s.box.at(-1);
      last.text = last.text.replace(/@\S*$/, `@${FILE} `);
      return;
    }
    const text = s.box.map((piece) => piece.text).join("");
    if (!text.trim()) return;
    // Alt+M sends one message the other way than the setting. With sendNow that is from Antigravity's docs, not seen.
    const message = { text, pieces: s.box, at: now(), key: name, handed: look === "agy" && (name === "alt+m") !== s.sendNow };
    s.box = [];
    const command = /^\/([a-z-]+)\s*$/.exec(text)?.[1];
    if (s.shell) {
      s.shell = false;
      receive(message, "shell");
    } else if (command === "compact" && look === "codex" && (s.turn || s.compacting)) {
      s.blocks.push({ kind: "note", text: "■ '/compact' is disabled while a task is in progress." });
    } else if (command === "compact") {
      if (s.turn || s.compacting) throw new Error(`Nobody has seen what ${look} does with /compact while it works.`);
      compact(true);
    } else if (command) receive(message, "lost");
    else if (s.compacting) {
      receive(message, "compacting");
      hold(message);
    } else if (!s.turn) begin([message], "idle");
    else if (look === "codex" && name === "enter") {
      cli.log.steer(message);
      takeIn([message]);
    } else hold(message);
  }

  /** A key while something else has the input box's place. */
  function toPrompt(one) {
    if (s.prompt === "locked") {
      const ch = (one.paste ?? one.text ?? "").trim().toLowerCase();
      if (ch === "r") {
        if (!options.canUnlock || options.canUnlock()) show(null);
      } else if (ch === "f") {
        show(null);
      } else if (one.name === "escape" || ch === "q") {
        show(null);
      }
      return;
    }
    const answered = s.prompt === "approval" || s.prompt === "question" ? s.prompt : null;
    const text = one.paste ?? one.text;
    const answers = cli.choices[s.prompt] ?? [];
    if (text !== undefined) receive({ text }, answered ?? "lost");
    else if (one.name === "escape" && answered) interrupt();
    // What happens at either end of the list was not seen: it stays there.
    else if (one.name === "up") s.choice = Math.max(0, s.choice - 1);
    else if (one.name === "down") s.choice = Math.min(Math.max(0, answers.length - 1), s.choice + 1);
    else if (one.name === "enter" && answers.length) choose(answers[s.choice], answered);
  }

  function choose(answer, answered) {
    const no = answer.startsWith("No");
    if (!answered && no) throw new Error("Nobody has seen what comes after a No to the trust question.");
    if (answered) receive({ text: answer }, answered);
    if (answered && no) return interrupt();
    if (answered === "question") cli.answered();
    show(null);
  }

  // ---------------------------------------------------------------- turns

  function receive(message, how) {
    if (!message.counted) received.push({ text: message.text, how, at: now() });
    message.counted = true;
  }

  function hold(message) {
    // Antigravity takes along what was already waiting.
    if (message.handed) for (const other of s.held) other.handed = true;
    s.held.push(message);
    cli.log.held?.(message);
  }

  /** A turn begins with these messages: one, or everything Antigravity held. */
  function begin(messages, how) {
    for (const message of messages) receive(message, how);
    const replies = messages.map((message) => options.reply?.(message.text, how) ?? {});
    const run = replies.flatMap((reply) => reply.run ?? []);
    const wanted = replies.find((reply) => reply.steps !== undefined)?.steps ?? (run.length ? 1 : steps);
    const words = replies.flatMap((reply) => reply.say ?? []).join("\n");
    for (const text of cli.sent(messages)) s.blocks.push({ kind: "message", text });
    start([...run, ...commandsOf(wanted)], words || say, () => cli.log.begin(messages, how));
  }

  function start(commands, words, log) {
    s.turns += 1;
    s.stopped = false;
    s.turn = { began: now(), commands, say: words, step: 0, stepBegan: now(), tool: null };
    log();
    next();
  }

  /** The next step begins: a command, or writing the answer when no command is left. */
  function next() {
    const { turn } = s;
    const command = turn.commands.shift();
    turn.step += 1;
    turn.stepBegan = now();
    turn.tool = command === undefined ? null : toolOf(command, "running");
    if (!turn.tool) return;
    s.blocks.push(turn.tool);
    cli.log.call(turn.tool);
  }

  const toolOf = (command, state, title = `Run ${command}`) => ({ kind: "tool", command, title, state, began: now(), out: "", id: s.id() });

  /** The running turn takes these messages. */
  function takeIn(messages) {
    for (const text of cli.sent(messages)) s.blocks.push({ kind: "message", text, at: now() });
    const replies = messages.map((message) => {
      receive(message, "mid-turn");
      return options.reply?.(message.text, "mid-turn") ?? {};
    });
    s.turn.commands.unshift(...replies.flatMap((reply) => reply.run ?? []));
    s.turn.say = [s.turn.say, ...replies.flatMap((reply) => reply.say ?? [])].join("\n");
  }

  /**
   * The running step ends: its command is done, with `out` as what it printed, and the held messages
   * go in as this CLI does it; or the answer is written and the turn is over.
   */
  function step(out = "ok") {
    const { turn } = s;
    if (!turn) throw new Error("No turn is running.");
    if (s.compacting || s.prompt === "approval" || s.prompt === "question") throw new Error("The turn stands still until the compaction, approval or question is over.");
    if (turn.tool) {
      Object.assign(turn.tool, { state: "done", out });
      const taken = s.held.filter(cli.takes);
      s.held = s.held.filter((message) => !taken.includes(message));
      cli.log.done(turn.tool, taken);
      if (taken.length) takeIn(taken);
      next();
    } else if (turn.commands.length) next();
    else {
      s.turn = null;
      s.rest = "done";
      cli.over(turn, { kind: "end", seconds: secondsSince(s, turn.began), at: now() });
      cli.log.over(turn, s.held.length > 0);
      release();
    }
    tell();
  }

  /** Nothing runs any more: what was held begins the next turn. */
  function release() {
    // Several at once were not seen. Claude Code's docs say they go out in the order they were typed.
    const messages = s.held.splice(0, look === "agy" ? s.held.length : 1);
    if (messages.length) begin(messages, "after-turn");
  }

  /** Esc during a turn. */
  function interrupt() {
    const { turn, prompt } = s;
    if (!turn) return show(null);
    Object.assign(s, { turn: null, prompt: null, askedCommand: null, compacting: null, stopped: true, rest: "idle" });
    if (turn.tool) turn.tool.state = "stopped";
    cli.stopped(turn.tool, prompt);
    cli.log.stopped(turn);
    // By its docs Claude Code sends what was queued right away. Antigravity puts it back into the box,
    // and so does the model for a message Codex queued with Tab (not seen).
    if (look === "claude") release();
    else if (s.held.length) s.box.unshift({ text: s.held.splice(0).map((message) => message.text).join("\n") });
    // On the way: Codex goes on for a moment, Antigravity is idle before the commands it left behind count again.
    if (look === "codex" && prompt) report(cli.status("working"));
    if (look === "agy") report(cli.status("idle"));
    tell();
  }

  /** @param {Prompt | null} prompt What takes the input box's place, or null for the box with what was typed in it. */
  function show(prompt, command) {
    if (prompt && !cli.prompts[prompt]) throw new Error(`Nobody has seen the ${prompt} screen of ${look}.`);
    s.prompt = prompt;
    s.choice = 0;
    s.askedCommand = prompt ? (command ?? null) : null;
    if (command && s.turn?.tool) s.turn.tool.command = command;
    if (s.turn?.tool) s.turn.tool.state = prompt === "approval" || prompt === "question" ? "waiting" : "running";
    tell();
  }

  /** A compaction begins or is over. One in the middle of a turn was not seen: the turn just waits. */
  function compact(on) {
    if (on === Boolean(s.compacting)) return;
    if (on) {
      s.compacting = { began: now() };
      if (!s.turn) cli.log.compacting?.();
      if (!s.turn && look !== "codex") s.blocks.push({ kind: "message", text: "/compact" });
    } else {
      const ran = secondsSince(s, s.compacting.began);
      s.compacting = null;
      cli.compacted(ran);
      cli.log.compacted(ran, s.held.length > 0 && !s.turn);
      if (!s.turn) {
        s.rest = "done";
        release();
      }
    }
    tell();
  }

  /** So many commands run on by themselves; with fewer than before, the oldest have finished. */
  function background(count) {
    while (s.tasks.length < count) {
      const task = toolOf(`./watch.sh ${++watches}`, "background", `Watch ${watches}`);
      s.tasks.push(task);
      // Above the running command, which stays the last one.
      s.blocks.splice(s.blocks.length - (s.turn?.tool ? 1 : 0), 0, task);
      // Only a turn can start a command, so outside one the log stays as it is.
      if (s.turn) cli.log.background(task);
    }
    const over = s.tasks.splice(0, Math.max(0, s.tasks.length - count));
    if (over.length) cli.log.ended?.(over);
    // Finishing during a turn was not seen: the command is just gone. After Esc Antigravity stays idle.
    if (over.length && cli.woken && !s.turn && !s.compacting && !(look === "agy" && s.stopped)) {
      cli.woken(over);
      start([], "The background command has finished.", () => cli.log.woken(over));
    }
    tell();
  }

  // ---------------------------------------------------------------- what it shows

  /** The state in the words of OSC 7501, whenever it changes. */
  function tell() {
    const running = s.tasks.length > 0 && look !== "codex";
    if (s.prompt === "approval") report(cli.status("blocked", "permission", commandAsked(s)));
    else if (s.prompt === "question") report(cli.status("blocked", "question"));
    else if (s.turn || s.compacting) report(cli.status("working"));
    else report(cli.status(running ? "working" : s.rest, undefined, running && look === "claude" ? `${shells(s.tasks.length)} still running` : undefined));
  }

  function report(pairs) {
    if (pairs === reported) return;
    reported = pairs;
    options.onStatus?.(pairs);
  }

  /** The screen as the CLI paints it: rows with the escape codes around faint text, and the cursor. */
  function paint() {
    const { rows, cursor } = (cli.prompts[s.prompt] ?? cli.draw)();
    return { rows: rows.map((row) => clip(row, s.cols)), cursor };
  }

  tell();
  return {
    key,
    step,
    show,
    compact,
    background,
    interrupt,
    /** A person typed this and hasn't sent it. */
    draft: (text) => key(text.replaceAll("\n", "\x1b\r")),
    resize: (cols, rows) => Object.assign(s, { cols, rows }),
    paint,
    /** The screen as TerminalLook has it: without the blanks at the end of a row, but with a no-break space there. */
    screen() {
      const { rows, cursor } = paint();
      return { rows: rows.map((row) => cut(bare(row))), solid: rows.map((row) => cut(solid(row))), cursor };
    },
    get state() {
      return {
        working: Boolean(s.turn || s.compacting),
        prompt: s.prompt,
        /** How many turns have begun. */
        turns: s.turns,
        /** Which step of the running turn this is, from 1; 0 without a turn. */
        step: s.turn?.step ?? 0,
        /** The command that step runs, or null while it writes the answer. */
        command: s.turn?.tool?.command ?? null,
        compacting: s.compacting !== null,
        /** Messages it still holds. */
        held: s.held.map((message) => message.text),
      };
    },
    received,
  };
}

// ------------------------------------------------------------------ keys, rows and times

const PASTE = "\x1b[200~";
const PASTED = "\x1b[201~";
const NAMES = { "\r": "enter", "\n": "newline", "\t": "tab", "\x7f": "backspace", "\b": "backspace" };

/**
 * What was written, cut into keys. A sequence that isn't all there yet comes back as `rest`; a call
 * of nothing but ESC (`lone`) is the Esc key.
 */
function keysIn(bytes, lone) {
  const keys = [];
  let at = 0;
  while (at < bytes.length) {
    const rest = bytes.slice(at);
    if (rest.startsWith(PASTE)) {
      const end = rest.indexOf(PASTED);
      if (end < 0) return { keys, rest };
      keys.push({ paste: rest.slice(PASTE.length, end).replace(/\r\n?/g, "\n") });
      at += end + PASTED.length;
    } else if (rest[0] === "\x1b") {
      // An arrow, a focus report or a terminal's answer is one sequence. Only the arrows do something here, in a menu.
      const sequence = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|O.|[^[\]O\x1b])/.exec(rest)?.[0];
      const cut = rest.indexOf("\x1b", 1);
      if (!sequence && cut < 0 && !(lone && rest === "\x1b")) return { keys, rest };
      if (sequence === "\x1bm") keys.push({ name: "alt+m" });
      else if (sequence === "\x1b[A" || sequence === "\x1b[B") keys.push({ name: sequence === "\x1b[A" ? "up" : "down" });
      else if (sequence === "\x1b\r") keys.push({ name: "newline" });
      else if (!sequence && (cut === 1 || rest === "\x1b")) keys.push({ name: "escape" });
      at += sequence?.length ?? (cut < 0 ? 1 : cut);
    } else {
      const text = /^[^\x00-\x1f\x7f]+/.exec(rest)?.[0];
      if (text) keys.push({ text });
      else if (NAMES[rest[0]]) keys.push({ name: NAMES[rest[0]] });
      at += text?.length ?? 1;
    }
  }
  return { keys, rest: "" };
}

const NBSP = "\u00a0";

/** Text a CLI draws faint. */
const dim = (text) => `\x1b[2m${text}\x1b[22m`;
const bare = (row) => row.replace(/\x1b\[\d+m/g, "");
/** The row with its faint text blanked out, column for column. */
const solid = (row) => row.replace(/\x1b\[2m([^\x1b]*)\x1b\[22m/g, (_, faint) => " ".repeat(faint.length));

const cut = (row) => row.replace(/ +$/, "");

/** The row filled up with spaces, as a CLI writes one with a background colour. */
const full = (row, width) => row + " ".repeat(Math.max(0, width - bare(row).length));

/** Two texts at the two ends of a row. */
const apart = (left, right, width) => left + " ".repeat(Math.max(1, width - left.length - right.length)) + right;

/** The row cut at the edge of the screen. */
function clip(row, width) {
  let left = width;
  return row.replace(/(\x1b\[\d+m)|([^\x1b]+)/g, (_, code, text) => {
    if (code) return code;
    const part = text.slice(0, left);
    left -= part.length;
    return part;
  });
}

/** Text in rows of at most `width` columns, cut at spaces where there are any. */
function wrap(text, width) {
  const rows = [];
  for (const line of text.split("\n")) {
    let rest = line;
    while (rest.length > width) {
      const space = rest.lastIndexOf(" ", width);
      rows.push(rest.slice(0, space > 0 ? space : width).trimEnd());
      rest = rest.slice(space > 0 ? space + 1 : width);
    }
    rows.push(rest);
  }
  return rows;
}

/** A mark with text beside it, its further rows lined up under the first. */
const under = (mark, text, width) => wrap(text, width - mark.length).map((row, i) => (i ? " ".repeat(mark.length) : mark) + row);

/** The input box: its mark and what was typed, or the hint that stands in an empty one. The cursor is after the text. */
function inputBox(s, mark, hint, width) {
  const shown = s.box.map((piece) => piece.label ?? piece.text).join("");
  if (!shown) return { rows: [hint ? mark + hint : mark.replace(/ $/, "")], cursor: { row: 0, col: mark.length } };
  const rows = under(mark, shown, width);
  return { rows, cursor: { row: rows.length - 1, col: rows.at(-1).length } };
}

/** The input box with at most `most` rows: the end stays, where the cursor is. `first` makes its first row from the one that is there and how many are hidden. */
function inRoom({ rows, cursor }, most, first) {
  const hidden = rows.length - Math.max(1, most);
  if (hidden <= 0) return { rows, cursor };
  return { rows: [first(rows[hidden], hidden), ...rows.slice(hidden + 1)], cursor: { row: cursor.row - hidden, col: cursor.col } };
}

/** A screen with the input box at its bottom, and the end of the transcript in the room above. */
function boxAtBottom(s, above, bottom, cursor, filler) {
  const room = Math.max(0, s.rows - bottom.length);
  const shown = above.slice(Math.max(0, above.length - room));
  while (shown.length < room) shown.push(filler);
  // In a terminal that is too low even so, the last rows stay.
  const over = Math.max(0, bottom.length - s.rows);
  return { rows: [...shown, ...bottom.slice(over)], cursor: { row: room + cursor.row - over, col: cursor.col } };
}

/** What the box holds while it is only the name of a command, and the commands that fit it. */
function menu(s, commands) {
  const typed = s.box.length === 1 && !s.shell && /^\/[a-z-]*$/.test(s.box[0].text) ? s.box[0].text : null;
  return typed === null ? [] : commands.filter(([name]) => name.startsWith(typed));
}

/** A name with "@" at the end of what is typed opens a list of files. */
const naming = (s) => !s.shell && !s.box.at(-1)?.label && /(?:^|\s)@\S*$/.test(s.box.at(-1)?.text ?? "");
/** The one that every list has. */
const FILE = "demo.txt";

const commandsOf = (steps) => (Array.isArray(steps) ? steps : Array.from({ length: Math.max(0, steps - 1) }, (_, i) => `./work.sh ${i + 1}`));
/** The command an approval is about. */
const commandAsked = (s) => s.askedCommand ?? s.turn?.tool?.command ?? "touch notes.txt";
const shells = (count) => `${count} shell${count === 1 ? "" : "s"}`;
const tick = (s) => Math.floor(s.now() / 1000);
// Nobody saw a turn of more than a minute, so times stay in seconds.
const secondsSince = (s, at) => Math.floor((s.now() - at) / 1000);
const iso = (ms) => new Date(ms).toISOString();
const two = (n) => String(n).padStart(2, "0");
/** "10:18 AM", in the terminal's time zone. */
function clock(ms) {
  const time = new Date(ms);
  return `${time.getHours() % 12 || 12}:${two(time.getMinutes())} ${time.getHours() < 12 ? "AM" : "PM"}`;
}
/** 2026-12-22T10:19:11+08:00, in the terminal's time zone. */
function localTime(ms) {
  const offset = -new Date(ms).getTimezoneOffset();
  return `${iso(ms + offset * 60_000).slice(0, 19)}${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
}
const pairs = (...parts) => parts.filter(Boolean).join(":");
const coded = (key, text) => text && `${key}=${Buffer.from(text).toString("base64")}`;

// ------------------------------------------------------------------ Claude Code

/** Enter during a turn holds the message, and the end of the running command hands it to the agent. */
function claudeCode(s, emit) {
  const mark = (answer) => (answer === s.choice ? "❯" : " ");
  const QUESTION = "Which colour do you like, red or blue?";
  const COMMANDS = [
    ["/add-dir", "Add a working directory"],
    ["/branch", "Create a branch of the current conversation at this point"],
    ["/btw", "Ask a side question without interrupting Claude"],
    ["/compact", "Free up context by summarizing the conversation so far"],
  ];
  const result = (text) => under(`  ⎿ ${NBSP}`, text, s.cols - 2);
  const message = (text) => under("❯ ", text, s.cols - 2).map((row) => full(row, s.cols));

  function command(tool) {
    const ran = secondsSince(s, tool.began);
    const out = tool.out.split("\n");
    const said = {
      running: ran < 3 ? "Running…" : `Running… (${ran}s)\n(ctrl+b to run in background)`,
      waiting: "Waiting…",
      stopped: "Interrupted · What should Claude do instead?",
      background: "Running in the background (↓ to manage)",
      done: out.length > 3 ? [...out.slice(0, 3), `… +${out.length - 3} lines (ctrl+o to expand)`].join("\n") : tool.out,
    }[tool.state];
    // The dot of a running command blinks.
    const dot = tool.state === "running" && tick(s) % 2 ? " " : "●";
    return [...under(`${dot} `, `Bash(${tool.command})`, s.cols - 2), ...result(said)];
  }

  const rowsOf = {
    message: (block) => [...message(block.text), ...(block.note ? result(block.note) : [])],
    tool: command,
    say: (block) => under("● ", block.text, s.cols - 2),
    end: (block) => [`✻ Worked for ${block.seconds}s · done ${clock(block.at)}${s.tasks.length && block === s.blocks.findLast((other) => other.kind === "end") ? ` · ${shells(s.tasks.length)} still running` : ""}`],
    answered: () => ["● Answered Claude's questions:", ...result(`· ${QUESTION} → Red`)],
    woken: (block) => [`● Background command "${block.title}" completed (exit code 0)`],
    stopped: () => result("Interrupted · What should Claude do instead?"),
    compacted: () => ["∷ Conversation compacted (ctrl+o to see the summary)", ...under("  ", `Earlier messages are saved in ${sessionLog("claude", { ...s, home: "~" })}`, s.cols - 2), ""],
  };

  /** Everything above the input box. The screen fills from the top. */
  function above() {
    const rows = [" ▐▛███▛█   Claude Code v2.1.354", "▝▜██████▀  Haiku 5.5 with low effort · API Usage Billing", ` ▝▝   ▝▝   ${s.folder}`, ""];
    const add = (more) => rows.push("", ...more);
    const { turn, held } = s;
    // A question is a step of its own: the command comes after it.
    for (const block of s.blocks) if (s.prompt !== "question" || block !== turn?.tool) add(rowsOf[block.kind](block));
    // The answer comes out a line a second, without the spinner. One line comes out whole at the end.
    const lines = turn && !turn.tool ? turn.say.split("\n") : [];
    const written = lines.length > 1 ? secondsSince(s, turn.stepBegan) + 1 : lines.length;
    if (lines.length > 1) add(under("● ", lines.slice(0, written).join("\n"), s.cols - 2));
    held.forEach((one, i) => {
      const all = message(one.text);
      const room = held.length > 1 ? 8 : 11;
      add([...all.slice(0, room), ...(all.length > room ? [`  … +${all.length - room} lines`] : []), ...(i === held.length - 1 ? ["  ⎿  Queued · ctrl+x ctrl+s to send now"] : [])]);
    });
    const waits = s.prompt === "approval" || s.prompt === "question";
    const frame = ["·", "✢", "*", "✶", "✻", "✽"][tick(s) % 6];
    const ran = secondsSince(s, (s.compacting ?? turn)?.began ?? s.now());
    // What the agent has written so far. While a command runs, nothing is added to it.
    const tokens = ran ? ` · ↓ ${s.compacting ? ran * 120 : turn?.step * 169} tokens` : "";
    if (s.compacting) add([`${frame} Compacting conversation… (${ran}s${tokens})`]);
    else if (turn && !waits && written >= lines.length) add([`${frame} Drizzling…${ran ? ` (${ran}s${tokens})` : ""}`]);
    return rows;
  }

  /** The last rows of a screen that fills from the top. Its bottom row stays empty. */
  function screen(rows, cursor) {
    const gone = Math.max(0, rows.length - s.rows + 1);
    const shown = rows.slice(gone);
    while (shown.length < s.rows) shown.push("");
    return { rows: shown, cursor: { row: cursor.row - gone, col: cursor.col } };
  }

  /** Rows under the transcript, with the cursor in one of them. */
  function bottom(more, row, col) {
    const rows = above();
    return screen([...rows, "", ...more], { row: rows.length + 1 + row, col });
  }

  function footer() {
    const folded = s.box.some((piece) => piece.label);
    const count = s.tasks.length ? `${shells(s.tasks.length)} · ← 1 agent · ↓ to manage` : "? for shortcuts · ← 1 agent";
    const left = s.shell ? "! for shell mode" : folded ? "paste again to expand" : s.box.length ? "⏸ manual mode on" : `⏸ manual mode on · ${s.turn || s.compacting ? "esc to interrupt · ← 1 agent" : count}`;
    // The hint on the right is there for the first seconds, and beside a folded paste.
    return folded || s.now() - s.opened < 10_000 ? apart(`  ${left}`, "○ low · /effort", s.cols - 2) : `  ${left}`;
  }

  const rule = () => "─".repeat(s.cols);
  const base = { userType: "external", entrypoint: "cli", cwd: s.cwd, sessionId: s.session, version: "2.1.354" };
  let parent = null;
  let prompt = "";
  let prompts = 0;

  /** One row of the conversation, hung under the one before it. */
  function row(fields, at = s.now()) {
    const uuid = s.id();
    emit({ parentUuid: parent, isSidechain: false, ...fields, uuid, timestamp: iso(at), ...base });
    parent = uuid;
    return uuid;
  }
  const queue = (operation, more) => emit({ type: "queue-operation", operation, timestamp: iso(s.now()), sessionId: s.session, ...more });
  const user = (content, more, at) => row({ promptId: prompt, type: "user", message: { role: "user", content }, ...more }, at);
  const assistant = (content, stop) => row({ message: { model: "claude-haiku-5-5", id: `msg_${s.id()}`, type: "message", role: "assistant", content: [content], stop_reason: stop }, type: "assistant" });
  /** Long pastes are marked as pasted for the agent. */
  const logged = (one) => one.pieces.map((piece) => (piece.label ? `<pasted_content id="7c3e">\n${piece.text}\n</pasted_content id="7c3e">` : piece.text)).join("");
  const position = () => ({ turnPromptId: prompt, turnPosition: { promptIndex: prompts, turnIndex: s.turns } });
  const call = (tool, more) => {
    tool.row = assistant({ type: "tool_use", id: tool.id, name: "Bash", input: { command: tool.command, description: tool.title, ...more } }, "tool_use");
  };
  const returned = (tool, text, more) =>
    user([{ tool_use_id: tool.id, type: "tool_result", content: text, is_error: false }], {
      toolUseResult: { stdout: more ? "" : text, stderr: "", interrupted: false, isImage: false, noOutputExpected: false, ...more },
      sourceToolAssistantUUID: tool.row,
    });

  return {
    fold(text, n) {
      const more = text.split("\n").length - 1;
      return more > 2 || text.length > 800 ? `[Pasted text #${n}${more ? ` +${more} lines` : ""}]` : undefined;
    },
    takes: () => true,
    sent: (messages) => messages.map((one) => one.text),
    status: (state, kind, text) => pairs(`state=${state}`, "app=claude-code", kind && `kind=${kind}`, coded("msg", kind === "permission" ? `approve Bash: ${text}` : text)),
    choices: { approval: ["Yes", "Yes, and always allow access", "Yes, and switch to auto mode", "No"], question: ["Red", "Blue", "Type something else"] },
    draw() {
      const hint = s.held.length ? "Press up to edit queued messages" : s.blocks.length ? "" : 'Try "fix the failing test"';
      // The first letter is under the cursor, which Claude Code draws itself, and so it isn't faint.
      const { rows: box, cursor } = inputBox(s, `${s.shell ? "!" : "❯"}${NBSP}`, hint && hint[0] + dim(hint.slice(1)), s.cols - 2);
      const list = naming(s) ? [`    + ${FILE}`] : menu(s, COMMANDS).map(([name, about], i) => `  ${i ? " " : "❯"} ${name.padEnd(39)}${about}`);
      return bottom([rule(), ...box, rule(), ...(list.length ? list : [footer()])], cursor.row + 1, cursor.col);
    },
    prompts: {
      approval() {
        const line = "╌".repeat(s.cols);
        const asked = commandAsked(s);
        const rows = [
          rule(),
          " Bash command",
          ` Run ${asked}`,
          "",
          line,
          ` ${asked}`,
          line,
          "",
          " Do you want to proceed?",
          ` ${mark(0)} 1. Yes`,
          ` ${mark(1)} 2. Yes, and always allow access to`,
          `      ${s.folder} from this project`,
          ` ${mark(2)} 3. Yes, and switch to auto mode · auto mode handles these prompts for you`,
          ` ${mark(3)} 4. No`,
          "",
          " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
        ];
        return bottom(rows, 9 + s.choice + (s.choice > 1 ? 1 : 0), 1);
      },
      question: () => bottom([rule(), "  Ask · Colour", "", `  ${QUESTION}`, `  ${mark(0)} 1. Red`, "       Red", `  ${mark(1)} 2. Blue`, "       Blue", `  ${mark(2)} 3. Type something else`, "", "  ↑/↓ to navigate · enter to select · esc to cancel"], 4, 2),
      transcript: () => bottom([dim(rule()), apart("  Showing detailed transcript · ctrl+o to toggle · ctrl+e to show all", "verbose", s.cols - 1)], 2, 0),
    },
    over: (turn, end) => s.blocks.push({ kind: "say", text: turn.say }, end),
    stopped: (tool) => tool || s.blocks.push({ kind: "stopped" }),
    answered() {
      s.blocks.splice(s.blocks.length - (s.turn?.tool ? 1 : 0), 0, { kind: "answered" });
      const tool = { id: s.id() };
      assistant({ type: "tool_use", id: tool.id, name: "AskUserQuestion", input: { questions: [{ question: QUESTION, header: "Colour", multiSelect: false, options: [{ label: "Red", description: "Red" }, { label: "Blue", description: "Blue" }] }] } }, "tool_use");
      user([{ type: "tool_result", content: `Your questions have been answered: "${QUESTION}"="Red". You can now continue with these answers in mind.`, tool_use_id: tool.id }]);
    },
    woken: (tasks) => s.blocks.push(...tasks.map((task) => ({ kind: "woken", title: task.title }))),
    compacted() {
      if (s.turn) return;
      // Only the last answer stays on screen.
      const last = s.blocks.slice(-3);
      last.at(-1).note = "Compacted (ctrl+o to see full summary)";
      s.blocks.splice(0, s.blocks.length, { kind: "compacted" }, ...last);
    },
    log: {
      begin([one], how) {
        prompt = s.id();
        prompts += 1;
        user(logged(one), { permissionMode: "default", origin: { kind: "human" }, promptSource: how === "idle" ? "typed" : "queued", ...(how === "idle" ? {} : { sentAtMs: one.at }), turnOrigin: "human", ...position() });
      },
      // During a compaction the row doesn't say what is held.
      held: (one) => queue("enqueue", s.compacting ? {} : { content: logged(one) }),
      call,
      done(tool, taken) {
        for (const one of taken) {
          Object.assign(one, { uuid: s.id(), delivery: s.id() });
          queue("remove", { content: logged(one), reason: "absorbed_mid_turn", commandUuid: one.uuid, deliveryId: one.delivery });
        }
        returned(tool, tool.out);
        for (const one of taken) {
          row({
            attachment: { type: "queued_command", prompt: logged(one), source_uuid: one.uuid, delivery_id: one.delivery, commandMode: "prompt", origin: { kind: "human" }, timestamp: iso(one.at), humanTurn: true },
            type: "attachment",
            rendered: [{ content: `<system-reminder>\nThe user sent a new message while you were working:\n${logged(one)}\n</system-reminder>` }],
            renderedRole: "system",
          }, one.at);
        }
      },
      over(turn, more) {
        assistant({ type: "text", text: turn.say }, "end_turn");
        if (more) queue("dequeue");
        row({ type: "system", subtype: "turn_duration", durationMs: s.now() - turn.began, messageCount: turn.step * 2, isMeta: false });
      },
      stopped({ tool }) {
        const refused = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
        if (tool) user([{ type: "tool_result", content: refused, is_error: true, tool_use_id: tool.id }], { toolUseResult: "User rejected tool use", toolDenialKind: "user-rejected", sourceToolAssistantUUID: tool.row });
        user([{ type: "text", text: `[Request interrupted by user${tool ? " for tool use" : ""}]` }], { rowSource: "harness" });
      },
      background(task) {
        call(task, { run_in_background: true });
        returned(task, `Command running in background with ID: ${task.id}. Output is being written to: /tmp/${task.id}.output.`, { backgroundTaskId: task.id });
      },
      woken(tasks) {
        const content = tasks.map((task) => `<task-notification>\n<task-id>${task.id}</task-id>\n<tool-use-id>${task.id}</tool-use-id>\n<output-file>/tmp/${task.id}.output</output-file>\n<status>completed</status>\n<summary>Background command "${task.title}" completed (exit code 0)</summary>\n</task-notification>`).join("\n");
        prompt = s.id();
        queue("enqueue", { content });
        queue("dequeue");
        user(content, { permissionMode: "default", origin: { kind: "task-notification", producer: "session-task", runId: s.id() }, promptSource: "system", sentAtMs: s.now(), rowSource: "recorded", turnOrigin: "task_notification", ...position() });
      },
      compacted(ran, more) {
        const began = s.now() - ran * 1000;
        emit({ type: "derived-from", v: 1, sessionId: s.session, sessions: [{ type: "claude_code_session", id: s.session, via: "compact" }] });
        if (more) queue("dequeue");
        row({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", level: "info", compactMetadata: { trigger: s.turn ? "auto" : "manual", preTokens: 44995, postTokens: 10843, durationMs: ran * 1000 } });
        user("This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.", { isVisibleInTranscriptOnly: true, isCompactSummary: true, rowSource: "local" });
        if (s.turn) return;
        user("<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a message.</local-command-caveat>", { isMeta: true, rowSource: "harness" }, began);
        user("<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>", { rowSource: "local" }, began);
        user("<local-command-stdout>\x1b[2mCompacted (ctrl+o to see full summary)\x1b[22m</local-command-stdout>", { rowSource: "local" });
      },
    },
  };
}

// ------------------------------------------------------------------ Codex

/** Enter during a turn goes to the agent at once. Tab holds a message for the next turn. */
function codex(s, emit) {
  const COMMANDS = [["/compact", "summarize conversation to prevent hitting the context limit"]];
  const REFUSED = "■ Conversation interrupted - use /feedback if something went wrong";
  const edge = () => full("", s.cols);
  /** Above and under the input box. */
  const border = () => (s.colours ? edge() : "─".repeat(s.cols));
  /** A message on its way to the agent stands under the working row for a moment. */
  const underway = (block) => block.kind === "message" && s.now() - block.at < 100;

  const rowsOf = {
    message: (block) => [edge(), ...under("› ", block.text, s.cols - 1).map((row, i) => full(i ? row : dim("› ") + row.slice(2), s.cols)), edge()],
    say: (block) => under("• ", block.text, s.cols - 1).map((row, i) => (i ? row : dim("• ") + row.slice(2))),
    end: (block) => [full(dim(`▸ Worked for ${block.seconds}s • ${clock(block.at)}`), s.cols)],
    note: (block) => under("", block.text, s.cols - 1),
    compacted: (block) => [`${dim("• ")}Context compacted · ${block.seconds}s`, ...(block.at ? [" ", full(dim(`  Worked for ${block.seconds}s • ${clock(block.at)}`), s.cols)] : [])],
  };

  /** Commands one after another share a row that says how many there were. */
  function commands(tools) {
    const last = tools.at(-1);
    const count = tools.length > 1 ? `${tools.length} tool calls · ` : "";
    const exit = last.state === "stopped" ? " (exit 1)" : "";
    const row = full(dim(`    ▸ ${count}${last.state === "running" || last.state === "waiting" ? "Running" : "Ran"} ${last.command}${exit}`), s.cols);
    return last.refused ? [`✗ You canceled the request to run ${dim(last.command)}`, row] : [row];
  }

  function above() {
    const rows = [" ", `  >_ OpenAI Codex ${dim("(v0.178.0)")}`, `     ${dim(s.folder)}`, " "];
    const blocks = s.blocks.filter((block) => !underway(block));
    for (let i = 0; i < blocks.length; i++) {
      const tools = [];
      while (blocks[i]?.kind === "tool") tools.push(blocks[i++]);
      if (tools.length) rows.push(...commands(tools), " ");
      if (blocks[i]) rows.push(...rowsOf[blocks[i].kind](blocks[i]), " ");
    }
    return rows;
  }

  const screen = (bottom, row, col) => boxAtBottom(s, above(), bottom, { row, col }, " ");

  const terminals = (count) => `${count} background terminal${count === 1 ? "" : "s"} running · /ps to view · /stop to close`;

  /** Messages that wait: three rows of each, faint. */
  function waiting(head, messages) {
    const preview = (text) => {
      const rows = under("  ↳ ", text.split("\n").slice(0, 4).join("\n"), s.cols);
      return [...rows.slice(0, 3).map((row, i) => (i ? `    ${dim(row.slice(4))}` : dim(row))), ...(rows.length > 3 ? [dim("    …")] : [])];
    };
    return messages.length ? [dim("• ") + head, ...messages.flatMap(preview)] : [];
  }

  function status() {
    const first = s.blocks.find((block) => block.kind === "message")?.text.split("\n")[0] ?? "";
    const title = first.length > 60 ? `${first.slice(0, 59)}…` : first;
    return under("  ", ["GPT-6-Luna low", s.folder, title].filter(Boolean).join(" · "), s.cols);
  }

  const base = { cwd: s.cwd };
  let ordinal = 0;
  let turnId = "";
  const add = (type, payload) => emit({ timestamp: iso(s.now()), ordinal: ordinal++, type, ...(payload && { payload }) });
  const event = (type, payload) => add("event_msg", { type, ...payload });
  const item = (fields, turn = turnId) => event("item_completed", { thread_id: s.session, turn_id: turn, item: { id: s.id(), ...fields }, started_at_ms: s.now(), completed_at_ms: s.now() });
  const response = (role, content, kind) => add("response_item", { type: "message", role, content: [content], ...(kind && { internal_chat_message_metadata_passthrough: { turn_id: turnId, create_time: s.now() / 1000, content_item_kinds: [kind] } }) });
  /** Every message is there twice: as the agent gets it, and as an item of the turn. */
  function prompt(one) {
    response("user", { type: "input_text", text: one.text }, "user.text");
    item({ type: "UserMessage", client_id: s.id(), content: [{ type: "text", text: one.text, text_elements: [] }] });
  }
  function begin() {
    if (!ordinal) add("session_meta", { id: s.session, timestamp: iso(s.now()), cwd: s.cwd, originator: "codex-tui", cli_version: "0.178.0", source: "cli", history_mode: "paginated" });
    turnId = s.id();
    event("task_started", { turn_id: turnId, started_at: Math.floor(s.now() / 1000) });
  }
  const ran = (tool, status, code, turn) => item({ type: "CommandExecution", command: ["/usr/bin/bash", "-lc", tool.command], cwd: `file://${base.cwd}`, status, exit_code: code, aggregated_output: tool.out }, turn);
  const returned = (tool, output) => add("response_item", { type: "custom_tool_call_output", call_id: tool.id, output });

  return {
    fold: (text) => (text.length > 1000 ? `[Pasted Content ${text.length} chars]` : undefined),
    takes: () => false,
    sent: (messages) => messages.map((one) => one.text),
    status: (state, kind) => pairs(`state=${state}`, "app=codex", kind && `kind=${kind}`),
    choices: { approval: ["Yes, proceed", "Yes, and don't ask again", "No, and tell Codex what to do differently"] },
    draw() {
      const { cols, turn, compacting } = s;
      const whole = inputBox(s, s.shell ? "! " : "› ", s.shell ? "" : dim("Ask Codex to do anything"), cols - 1);
      // A box as tall as the terminal leaves the rows under it out. The arrow says that it goes on above.
      const { rows: box, cursor } = inRoom(whole, s.rows - 7, (row) => full(`› ${row.slice(2)}`, cols - 1) + dim("↑"));
      const tall = box.length < whole.rows.length;
      const list = naming(s) ? ["  enter/tab insert · esc close · ↑/↓ select · ←/→ filter"] : menu(s, COMMANDS).map(([name, about]) => full(`› ${name}  ${about}`, cols));
      const rows = [];
      const running = s.tasks.length + (turn?.tool ? 1 : 0);
      const spinner = (words, since) => {
        const time = ` (${secondsSince(s, since)}s • `;
        return `•${s.colours ? ` ${words}${dim(time)}` : dim(` ${words}${time}`)}esc${dim(` to interrupt)${running ? ` · ${terminals(running)}` : ""}`)}`;
      };
      if (compacting) rows.push(spinner("Compacting context", compacting.began), dim("  └ Making room to continue."), " ");
      else if (turn) rows.push(spinner("Working", turn.began), " ");
      else if (running) rows.push(dim(`  ${terminals(running)}`), " ");
      else if (!s.blocks.length && !list.length && !tall) rows.push(`  Local  ^x b ${dim("cycle")}`, " ");
      const steered = waiting(`Messages to be submitted after next tool call${dim(" (press ")}esc${dim(" to interrupt and send immediately)")}`, s.blocks.filter(underway).map((block) => block.text));
      const refused = waiting("Messages to be submitted at end of turn", s.held.filter((one) => one.key === "enter").map((one) => one.text));
      const queued = waiting("Queued follow-up inputs", s.held.filter((one) => one.key === "tab").map((one) => one.text));
      if (queued.length) queued.push(`    shift+←${dim(" edit last queued message")}`);
      for (const part of [steered, refused, queued]) if (part.length) rows.push(...part, " ");
      const footer = list.length ? "" : s.shell ? "Shell mode".padStart(cols - 1) : !s.box.length ? "  ← for agents · ? for shortcuts" : turn || compacting ? "  tab to queue message" : "";
      rows.push(...list, border());
      return screen([...rows, ...(s.colours ? box.map((row) => full(row, cols)) : box), border(), ...(tall ? [] : [...status(), footer])], rows.length + cursor.row, cursor.col);
    },
    prompts: {
      approval() {
        const asked = commandAsked(s);
        const rows = [
          "  Would you like to run the following command?",
          " ",
          "  Environment: local",
          " ",
          `  Reason: May I run ${asked} in the current folder?`,
          " ",
          `  $ ${asked}`,
          " ",
          " ",
          ...["Yes, proceed (y)", `Yes, and don't ask again for commands that start with \`${asked}\` (p)`, "No, and tell Codex what to do differently (esc)"].map((answer, i) => (i === s.choice ? full(`› ${i + 1}. ${answer}`, s.cols) : `  ${i + 1}. ${answer}`)),
          " ",
          full(`  ${dim("Press ")}enter${dim(" to confirm or ")}esc${dim(" to cancel")}`, s.cols),
        ];
        return screen(rows, rows.length - 1, s.cols);
      },
      locked() {
        const rows = [
          "  🔒 This conversation is open in another app",
          `  r${dim(" to retry")}`,
          `    ${dim("Close it there and press R to continue here.")}`,
          " ",
          `   r ${dim("retry")}  f ${dim("fork")}  ←/esc ${dim("command center")}`,
          `   ^c/q ${dim("exit")}  ^t ${dim("transcript")}`,
        ];
        return screen(rows, rows.length - 1, 2);
      },
    },
    over(turn, end) {
      // The turn's commands fold into the row that says how long it took.
      s.blocks = s.blocks.filter((block) => block.kind !== "tool" || block.began < turn.began);
      s.blocks.push(end, { kind: "say", text: turn.say });
    },
    stopped(tool, prompt) {
      if (tool) tool.refused = prompt === "approval";
      s.blocks.push({ kind: "note", text: REFUSED });
    },
    compacted: (seconds) => s.blocks.push({ kind: "compacted", seconds, at: s.turn ? null : s.now() }),
    log: {
      begin([one]) {
        const first = !ordinal;
        begin();
        if (first) response("user", { type: "input_text", text: `<environment_context>\n  <cwd>${s.cwd}</cwd>\n  <shell>bash</shell>\n</environment_context>` }, "environments.environment_context");
        prompt(one);
      },
      steer: prompt,
      call: (tool) => add("response_item", { type: "custom_tool_call", call_id: tool.id, name: "exec", input: `const r = await tools.exec_command({cmd:${JSON.stringify(tool.command)},yield_time_ms:20000});\ntext(r.output);\n` }),
      done(tool) {
        ran(tool, "completed", 0);
        returned(tool, `Script completed\nOutput:\n${tool.out}\n`);
        event("token_count");
      },
      over(turn) {
        item({ type: "AgentMessage", content: [{ type: "Text", text: turn.say }], phase: "final_answer" });
        response("assistant", { type: "output_text", text: turn.say });
        event("task_complete", { turn_id: turnId, root_turn_id: turnId, last_agent_message: turn.say, started_at: Math.floor(turn.began / 1000), completed_at: Math.floor(s.now() / 1000), duration_ms: s.now() - turn.began });
      },
      stopped({ tool, began }) {
        if (tool) {
          ran(tool, "declined", -1);
          returned(tool, `aborted by user after ${((s.now() - tool.began) / 1000).toFixed(1)}s`);
          event("token_count");
        }
        event("turn_aborted", { turn_id: turnId, reason: "interrupted", completed_at: Math.floor(s.now() / 1000), duration_ms: s.now() - began });
      },
      background(task) {
        task.turn = turnId;
        add("response_item", { type: "custom_tool_call", call_id: task.id, name: "exec", input: `const r = await tools.exec_command({cmd:${JSON.stringify(task.command)},yield_time_ms:1000});\ntext(r.session_id);\n` });
        returned(task, "Script completed\nOutput:\n99170\n");
      },
      // A command that ends later still belongs to the turn that started it.
      ended: (tasks) => {
        for (const task of tasks) if (task.turn) ran(task, "completed", 0, task.turn);
      },
      compacting: begin,
      compacted() {
        add("compacted", { message: "", replacement_history: [] });
        item({ type: "ContextCompaction" });
        if (!s.turn) event("task_complete", { turn_id: turnId, last_agent_message: null });
      },
    },
  };
}

// ------------------------------------------------------------------ Antigravity CLI

/**
 * Enter during a turn holds a message until the turn is over. Alt+M hands it to the running turn,
 * which takes it at the next step, and what was held with it.
 */
function antigravity(s, emit) {
  const mark = (answer) => (answer === s.choice ? ">" : " ");
  const COMMANDS = [
    ["/add-dir", "Add a directory to the workspace"],
    ["/agents", "List available custom agents"],
    ["/artifact", "View and review artifacts"],
    ["/btw", "Ask a side question without interrupting the current task"],
    ["/changelog", "Show release notes and changes"],
    // What it says about this one was not seen.
    ["/compact", ""],
  ];
  const STOPPED = "  ⎿  Interrupted · What should Antigravity CLI do instead?";
  const rule = () => "─".repeat(s.cols);
  let woken = false;

  const rowsOf = {
    message: (block) => ["─".repeat(60), ...under("> ", block.text, s.cols - 2)],
    say: (block) => under("  ", block.text, s.cols - 2),
    note: (block) => [block.text],
    compacted: (block) => [centre(" Conversation compacted ", "─"), centre(`23 steps summarized · context 20.8k → ~26.0k (981 summary) · took ${block.seconds}s`, " ").trimEnd()],
  };
  function centre(text, fill) {
    const room = Math.max(0, s.cols - 1 - text.length);
    return fill.repeat(Math.floor(room / 2)) + text + fill.repeat(Math.ceil(room / 2));
  }

  /** Commands one after another: those that ran in one row, the running one in its own. */
  function commands(tools) {
    const ran = tools.filter((tool) => tool.state === "done" || tool.state === "background");
    const last = tools.at(-1);
    const rows = [];
    if (ran.length) rows.push(`● Ran ${ran.length > 1 ? `${ran.length} commands ` : ""}(${ran.map((tool) => tool.command).join(" · ")})`);
    if (last.state === "running") rows.push(`● Running (${last.command}) (ctrl+o to expand)`);
    if (last.state === "waiting" || last.state === "stopped") rows.push(`● Ran (${last.command}) (ctrl+o to expand)`);
    return rows;
  }

  function above() {
    const rows = [
      "",
      "      ▄▀▀▄        Antigravity CLI 1.5.32",
      "     ▀▀▀▀▀▀       me@example.com",
      "    ▀▀▀▀▀▀▀▀      Gemini Helium (Low)",
      `   ▄▀▀    ▀▀▄     ${s.folder}`,
      "  ▄▀▀      ▀▀▄",
    ];
    for (let i = 0; i < s.blocks.length; i++) {
      const tools = [];
      while (s.blocks[i]?.kind === "tool") tools.push(s.blocks[i++]);
      if (tools.length) rows.push("", ...commands(tools));
      if (s.blocks[i]) rows.push("", ...rowsOf[s.blocks[i].kind](s.blocks[i]));
    }
    // The spinner and "Interrupted" stand right on the box, everything else a row above it.
    if ((!s.turn && !s.compacting && rows.at(-1) !== STOPPED) || s.prompt) rows.push("");
    return rows;
  }

  const screen = (bottom, row, col) => boxAtBottom(s, above(), bottom, { row, col }, "");

  /** The last row: a hint on the left, the model and the running commands on the right. */
  const footer = (left) => apart(left, `Gemini Helium · low${s.tasks.length ? ` · ${s.tasks.length} task(s) · /tasks` : ""}`, s.cols).replace("Gemini Helium · low", dim);

  function working() {
    const frame = ["⣾", "⢿", "⡿", "⣟", "⣯", "⣷", "⣽", "⣻"][tick(s) % 8];
    if (s.compacting) return [`${frame}  Compacting conversation… (${secondsSince(s, s.compacting.began)}s · esc to cancel)`];
    if (!s.turn) return [];
    const ran = secondsSince(s, s.turn.stepBegan);
    return [`${frame}  ${s.turn.tool ? `Running command...${ran ? ` ${ran}s` : ""}` : woken ? "Working..." : "Generating..."}`];
  }

  let stepIndex = 0;
  const seconds = (ms) => iso(ms).replace(/\.\d+Z$/, "Z");
  const add = (source, type, more, at = s.now(), status = "DONE") => emit({ step_index: stepIndex++, source, type, status, created_at: seconds(at), ...more });
  const input = (text, at) => add("USER_EXPLICIT", "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: ${localTime(at)}.\n</ADDITIONAL_METADATA>` }, at);
  const planned = (more) => add("MODEL", "PLANNER_RESPONSE", { model: "gemini-helium-low", input_tokens: 2734, cache_read_tokens: 15153, output_tokens: 69, ...more });
  const call = (tool, more) => planned({ tool_calls: [{ name: "run_command", args: { CommandLine: tool.command, WaitMsBeforeAsync: 10000, toolSummary: tool.title, ...more } }] });
  const generic = (tool, text, more, status) => add("MODEL", "GENERIC", { ...more, content: `Created At: ${localTime(tool.began)}\n${text}` }, tool.began, status);
  /** What goes in together: one text by default, one per message when they are sent at once. */
  const sent = (messages) => (s.sendNow ? messages.map((one) => one.text) : [messages.map((one) => one.text).join("\n")]);

  return {
    // Seen in full: 10 lines in a terminal of 24 rows, and 700 characters. Folded: 14 lines there, 9 in one of 14 rows, and 2600 characters.
    fold(text, n) {
      const lines = text.split("\n").length;
      return lines > s.rows / 2 ? `[Pasted text #${n} +${lines} lines]` : text.length > 1000 ? `[Pasted text #${n} ${text.length} chars]` : undefined;
    },
    takes: (one) => one.handed,
    sent,
    status: (state, kind, text) => pairs(`state=${state}`, kind && `kind=${kind}`, "app=antigravity", coded("msg", kind === "permission" ? `Approve Bash: ${text}` : state === "done" ? "Task complete" : text)),
    choices: {
      approval: [
        s.approvalStyle === "run-this-command" ? "Yes, run this command" : "Yes, run command",
        "Yes, and always allow in this conversation",
        "Yes, and always allow",
        "No, cancel",
      ],
      trust: ["Yes, I trust this folder", "No, exit"],
    },
    draw() {
      const { rows: box, cursor } = inRoom(inputBox(s, s.shell ? "! " : "> ", "", s.cols - 2), s.rows - 6, (_, hidden) => `> ↑ ${hidden + 1} more lines`);
      const held = s.held.map((one) => `▸ ${one.text.split("\n")[0]}...${one.handed ? "" : " (alt+m to send immediately)"}`);
      if (s.held.some((one) => one.handed)) held.push("  ⎿  Sending to agent...");
      const list = naming(s) ? [`> ${FILE}`] : menu(s, COMMANDS).map(([name, about], i) => `${i ? " " : ">"} ${name.padEnd(38)}${about}`);
      const tray = [...s.tasks].reverse().map((task) => `  ● [${localTime(task.began).slice(11, 19)}] ${task.command} running`);
      const left = s.shell ? " activated bash mode · esc to cancel" : s.held.length ? "  Press up to edit queued messages" : s.turn || s.compacting || list.length ? "esc to cancel" : s.box.length ? "" : "? for shortcuts";
      const rows = [...working(), ...held, rule()];
      return screen([...rows, ...box, rule(), ...(list.length ? [...list, "", "  ↑/↓ Navigate · enter Select · tab Complete"] : tray.length ? [...tray, rule()] : []), footer(left)], rows.length + cursor.row, cursor.col);
    },
    prompts: {
      approval() {
        const asked = commandAsked(s);
        const first = asked.split(" ")[0];
        const dotStyle = s.approvalStyle === "run-this-command";
        const heading = dotStyle ? "Run this command." : "Run this command?";
        const firstChoice = dotStyle ? "Yes, run this command" : "Yes, run command";
        if (dotStyle && s.cols < 80) {
          const optRows = [
            under(`${mark(0)} 1. `, firstChoice, s.cols),
            under(`${mark(1)} 2. `, `Yes, and always allow in this conversation for commands that start with '${first}'`, s.cols),
            under(`${mark(2)} 3. `, `Yes, and always allow for commands that start with '${first}' (Persist to settings.json)`, s.cols),
            under(`${mark(3)} 4. `, "No, cancel", s.cols),
          ];
          let selectedOffset = 0;
          for (let idx = 0; idx < s.choice; idx += 1) selectedOffset += optRows[idx].length;
          const rows = [
            "Command",
            rule(),
            "",
            "Requesting permission for:",
            ...under("   ", asked, s.cols),
            "",
            heading,
            ...optRows.flat(),
            "",
            ...under("  ", "↑/↓ Navigate · tab Amend · ctrl+g edit/expand command", s.cols),
            footer("esc to cancel"),
          ];
          const headingIdx = rows.indexOf(heading);
          return screen(rows, headingIdx + 1 + selectedOffset, 0);
        }
        const rows = [
          "Command",
          rule(),
          "",
          "Requesting permission for:",
          `   ${asked}`,
          "",
          heading,
          `${mark(0)} 1. ${firstChoice}`,
          `${mark(1)} 2. Yes, and always allow in this conversation for commands that start with '${first}'`,
          `${mark(2)} 3. Yes, and always allow for commands that start with '${first}' (Persist to settings.json)`,
          `${mark(3)} 4. No, cancel`,
          "",
          "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
          footer("esc to cancel"),
        ];
        return screen(rows, 7 + s.choice, 0);
      },
      trust() {
        const rows = [
          "Accessing workspace:",
          "",
          s.cwd,
          "",
          "Do you trust the contents of this project?",
          "",
          "Antigravity CLI requires permission to read, edit, and execute files here.",
          "",
          `${mark(0)} Yes, I trust this folder`,
          `${mark(1)} No, exit`,
          "",
          "  ↑/↓ Navigate · enter Confirm",
          footer(""),
        ];
        while (rows.length < s.rows) rows.push("");
        return { rows: rows.slice(0, s.rows), cursor: { row: 8 + s.choice, col: 0 } };
      },
    },
    over: (turn) => s.blocks.push({ kind: "say", text: turn.say }),
    stopped: () => s.blocks.push({ kind: "note", text: STOPPED }),
    // How it says in the transcript that it woke up was not seen.
    woken: () => {
      woken = true;
    },
    compacted: (seconds) => s.blocks.push({ kind: "compacted", seconds }),
    log: {
      begin(messages) {
        woken = false;
        for (const text of sent(messages)) input(text, s.now());
      },
      call,
      done(tool, taken) {
        generic(tool, `Completed At: ${localTime(s.now())}\nCommand exited with code 0.\n\nCommand output:\n${tool.out.replaceAll("\n", "\r\n")}\r\n`, { exit_code: 0 });
        // One row for all of them has the time of the last.
        const texts = taken.length ? sent(taken) : [];
        for (const [i, text] of texts.entries()) input(text, (texts.length > 1 ? taken[i] : taken.at(-1)).at);
      },
      over: (turn) => planned({ content: turn.say }),
      stopped: ({ tool }) => tool && generic(tool, "Step was canceled.", {}, "CANCELED"),
      background(task) {
        call(task, { IsDaemon: false, WaitMsBeforeAsync: 500 });
        generic(task, `Tool is running as a background task with task id: ${s.session}/task-${stepIndex}\nTask Description: ${task.command}`, {}, "RUNNING");
      },
      woken: (tasks) => add("SYSTEM", "SYSTEM_MESSAGE", { content: tasks.map((task) => `Background task finished: ${task.command}`).join("\n") }),
      compacting: () => input("/compact", s.now()),
      compacted: () => add("SYSTEM", "CHECKPOINT", { content: "Conversation compacted" }),
    },
  };
}

// ------------------------------------------------------------------ what both fronts need to know

/** Where a CLI keeps the log of a session that began at `at` (ms), in this home. */
function sessionLog(look, { home, cwd, session, at }) {
  if (look === "claude") return `${home}/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${session}.jsonl`;
  if (look === "agy") return `${home}/.gemini/antigravity-cli/brain/${session}/.system_generated/logs/transcript_full.jsonl`;
  const [day, time] = localTime(at).slice(0, 19).split("T");
  return `${home}/.codex/sessions/${day.replaceAll("-", "/")}/rollout-${day}T${time.replaceAll(":", "-")}-${session}.jsonl`;
}

/** Options of Claude Code and Codex without a value. */
const BARE = /^--(?:continue|last|verbose|ide|strict-mcp-config|full-auto|yolo|search|oss|dangerously-[\w-]+)$/;

/** The message a CLI is started with: Antigravity's comes after -i, the others' is the word that belongs to no option. */
function promptIn(look, argv) {
  if (look === "agy") return argv.includes("-i") ? argv[argv.indexOf("-i") + 1] : undefined;
  const words = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") return argv.at(-1);
    if (!arg.startsWith("-")) words.push(arg);
    else if (arg === "--allowedTools") while (argv[i + 1]?.startsWith("-") === false) i += 1;
    else if (!BARE.test(arg) && !arg.includes("=")) i += 1;
  }
  // `codex resume <id> <message>`, or `codex resume --last <message>`
  return words[0] === "resume" ? words[argv.includes("--last") ? 1 : 2] : words[0];
}

/** What a message from VibeForge says to answer it with: its id, and the name of the CLI it is from. */
function askedIn(text) {
  return { id: /\[\w+ (m[0-9a-f]{6}) from /.exec(text)?.[1] ?? "", from: /vibeforge tell (\S+)/.exec(text)?.[1] ?? "" };
}

module.exports = { createCli, sessionLog, promptIn, askedIn };
