// @ts-check
"use strict";
// VibeForge PTY host. Electron starts this on its own Node (ELECTRON_RUN_AS_NODE: Electron's
// binary run as plain Node), which loads node-pty's Node-API addon like any Node does. It owns
// every terminal: the process, a headless mirror of its screen, and the terminal files in the run
// folder. It speaks JSON lines on stdin and stdout.

// The switch that made Electron's binary start as Node is the host's alone: a terminal that kept
// it would start any Electron app run there (VS Code, VibeForge itself) as plain Node instead.
delete process.env.ELECTRON_RUN_AS_NODE;

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline");
const pty = require("node-pty");
const { Terminal } = require("@xterm/headless");
const { SerializeAddon } = require("@xterm/addon-serialize");
const { SCROLLBACK_LINES, attachCapture, captureWrite, captureSynced, captureFinish, liveScreen } = require("./terminal-capture.cjs");
const { attachTail } = require("./pty-drain.cjs");
const { StatusRecords } = require("./program-status.cjs");
const scrollback = require("./scrollback-file.cjs");

const FLUSH_MS = 6;
const PASTE_QUIET_MS = 700;
const PASTE_FIRST_OUTPUT_MS = 3000;
const PASTE_MAX_WAIT_MS = 20000;
/**
 * A CLI that never turns bracketed paste on (a custom one reading lines) gets its first prompt
 * once it has printed something and then held still this long.
 */
const PASTE_SETTLED_MS = 3000;
const ENTER_AFTER_PASTE_MS = 150;
/** How often a copy's terminal is checked for its setup command having handed over to the CLI. */
const SETUP_POLL_MS = 150;
/**
 * The largest terminal a pane may ask for. Far past any screen (a 4K monitor at a tiny font is
 * about 640 by 220), and small enough that a bad size can't make a mirror allocate gigabytes.
 */
const MAX_COLS = 1000;
const MAX_ROWS = 500;
/**
 * How long an ended terminal's last screen is kept, for a pane that opens just after it ended (a
 * CLI that refused a flag, an update run offline): without it the pane showed only the exit line.
 */
const ENDED_KEEP_MS = 30_000;
/**
 * However a quit goes (a terminal that won't end, a parent gone mid-write), the host is gone by
 * this long after it began: the steps before it wait at most about ten seconds.
 */
const EXIT_DEADLINE_MS = 12_000;
// Stop hangs up at once, then asks (SIGTERM) and insists (SIGKILL) after these.
const STOP_TERM_MS = 1500;
const STOP_KILL_MS = 4000;
const PROGRAM_POLL_MS = 1000;
// A terminal is "working" while the text on its screen keeps changing, and quiet once it has
// held still for a few seconds: a coding CLI's spinner ticks while it thinks and stops when it
// wants you. Rows are compared as text, so a CLI that redraws the same screen stays quiet.
const ACTIVITY_TICK_MS = 1000;
const WORK_ROWS = 3;
const QUIET_TICKS = 3;
// A pane that prints faster than its mirror parses or the app reads (cat of a big log) is paused
// at the pty, the way a real terminal is: the program waits on its write, and the host holds at
// most about this much per terminal instead of all of it.
const PENDING_HIGH = 8 * 1024 * 1024;
const PENDING_LOW = 2 * 1024 * 1024;
const PAUSED_LOOK_MS = 15;
/**
 * The answer to a program that asks whether this terminal knows OSC 7501. It is the only thing
 * ever written back about it. Claude Code and Antigravity CLI ask as they start, and say nothing
 * about themselves without it.
 */
const STATUS_ANSWER = "\x1b]7501;?\x1b\\";
/** Answers a second. The answer is the question's own bytes, so a program that prints what it reads asks again for ever. */
const MOST_ANSWERS = 10;
/** The longest `look` and `press` wait for a frame to be whole. Codex's take up to 5 ms. */
const FRAME_MOST_MS = 500;
/** What `press` may type: Enter, and Alt+M, which gives Antigravity CLI a message in the middle of its turn. */
const PRESS_KEYS = new Set(["\r", "\x1bm"]);
/** What it may type into a menu that stands in the place of an input box: Enter, Up and Down. */
const MENU_KEYS = new Set(["\r", "\x1b[A", "\x1b[B"]);

// The messages are typed in pty-protocol.ts, which the window's side (supervisor.ts) uses too.
/** @import { PtyAnswer, PtyLine, PtyOp, PtyRequest } from "./pty-protocol.js" */
/** @import { Capture, CaptureState } from "./terminal-capture.cjs" */
/** @import { Tail } from "./pty-drain.cjs" */
/** @import { IBufferCell, IBufferLine } from "@xterm/headless" */

/** @import { ScrollbackSink } from "./scrollback-file.cjs" */

/**
 * A run folder's terminal files and the mirror that writes them (scrollback-file.cjs keeps the raw output).
 * @typedef {Capture & ScrollbackSink} Sink
 */

/**
 * A prompt waiting for the program to settle before it is pasted.
 * @typedef {object} Paste
 * @property {string} text
 * @property {NodeJS.Timeout | undefined} quietTimer
 * @property {NodeJS.Timeout | undefined} capTimer
 * @property {NodeJS.Timeout | undefined} settleTimer
 * @property {boolean} done
 * @property {boolean} waiting Still waiting for a copy's setup command to hand over to the CLI.
 * @property {boolean} capped The longest wait is over: deliver whatever the program is doing.
 * @property {boolean} settled A CLI printed something and has held still since (PASTE_SETTLED_MS).
 * @property {boolean} shell The program is a shell: its first lines are commands, each with its Enter.
 * @property {() => void} deliver
 */

/**
 * One terminal: its process, its mirror and its files.
 * @typedef {Sink & {
 *   id: string,
 *   ptyToken: string,
 *   pid: number,
 *   cwd: string,
 *   argv: string[],
 *   term: import("node-pty").IPty,
 *   tail: Tail,
 *   cols: number,
 *   rows: number,
 *   seq: number,
 *   batch: string[],
 *   batchFirst: number | null,
 *   flushTimer: NodeJS.Timeout | undefined,
 *   exited: boolean,
 *   killTimers: NodeJS.Timeout[],
 *   stopAt?: number,
 *   paste: Paste | null,
 *   rec: Sink | null,
 *   recSeq?: number,
 *   dirty: boolean,
 *   screen: { rows: string[], base: number } | null,
 *   reflowed?: boolean,
 *   changes: number,
 *   stillTicks: number,
 *   working: boolean,
 *   unsent: number,
 *   paused: boolean,
 *   holds?: number,
 *   afterHold?: () => void,
 *   pauseTimer: NodeJS.Timeout | undefined,
 *   gone: boolean,
 *   exitWaiters?: Array<() => void>,
 *   closing?: Promise<void>,
 *   programKey?: string,
 *   records: InstanceType<typeof StatusRecords>,
 *   holder: number | null,
 *   statusKey: string,
 *   answers: number,
 * }} Session
 */

/**
 * What an ended terminal left on its screen, for a pane that attaches just after (ENDED_KEEP_MS).
 * @typedef {{ ansi: string, plain: string, seq: number, cols: number, rows: number, timer: NodeJS.Timeout }} EndedScreen
 */

/** @type {Map<string, Session>} */
const sessions = new Map();
/** @type {Map<string, EndedScreen>} */
const ended = new Map();
/** Stopped terminals whose leader has exited, while what they left behind is still being stopped. */
/** @type {Set<Promise<void>>} */
const draining = new Set();
/** Default secret-scrubbing flag for persisted scrollback & transcripts; toggled via `{ op: "scrub" }`. */
let defaultScrubSecrets = false;

/**
 * The window's end of the pipes has closed (its process died): nothing more is written to it, and
 * the host ends its terminals and goes. Writing on would only raise EPIPE again and again, and
 * each one reported on stderr, the same broken pipe, raised another: a host left spinning at full
 * CPU that never reached its exit, with no terminal's final screen written.
 */
let parentGone = false;

/**
 * @param {PtyLine} message
 * @param {(error?: Error | null) => void} [written]
 */
function send(message, written) {
  if (parentGone) {
    // Nobody reads it, but what waits on the write (flow control) still hears it is done.
    if (written) setImmediate(written);
    return;
  }
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`, written);
  } catch {
    parentGone = true;
    if (written) setImmediate(written);
  }
}

/**
 * Answer a request with what its op promises.
 * @template {PtyOp} Op
 * @param {{ reqId: string, op: Op }} msg
 * @param {PtyAnswer<Op>} body
 */
function reply(msg, body) {
  send({ reqId: msg.reqId, ...body });
}

/** @param {...unknown} parts */
function log(...parts) {
  try {
    process.stderr.write(`${parts.join(" ")}\n`);
  } catch {
    /* nobody is reading stderr any more */
  }
}

/** Trouble that repeats with every chunk (a full disk) goes in the log once a minute. */
const say = scrollback.limitedLog(log);

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 */
function signalGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * A headless copy of a terminal's screen. The line the cursor is on reflows on a resize like the
 * others: xterm leaves it alone by default (a shell redraws its own prompt), and a CLI waiting
 * below a long wrapped line lost the characters cut off at the new width, so the snapshot, the
 * text Viby reads and the run's saved screen all missed words the pane itself still showed.
 * @param {number} cols
 * @param {number} rows
 */
function newMirror(cols, rows) {
  return new Terminal({ cols, rows, scrollback: SCROLLBACK_LINES, allowProposedApi: true, reflowCursorLine: true });
}

/**
 * A size a pane asked for, within what a terminal can sensibly be.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} most
 */
function sizeOf(value, fallback, most) {
  const asked = Math.floor(Number(value)) || fallback;
  return Math.min(most, Math.max(2, asked));
}

// ------------------------------------------------------------------ scrollback file

// A session's own run folder and a recording inside a shell (below) both keep these files; each
// is a "sink": { runDir, mirror, serializer, scrollFd, scrollBytes, scrollFile }.

/**
 * The final screen and a text transcript, once the mirror has caught up; then the scrollback closes.
 * @param {Sink} sink
 * @param {() => void} done
 */
function closeSink(sink, done) {
  captureFinish(sink)
    .then((captured) => {
      if (sink.runDir) {
        // Each whole or not at all: a screen cut short would hide the scrollback the run falls back to.
        for (const [name, text] of [
          ["terminal.ansi", captured.ansi],
          ["transcript.txt", captured.transcript],
        ]) {
          try {
            scrollback.writeWhole(path.join(sink.runDir, name), text, Boolean(sink.scrubSecrets));
          } catch (error) {
            say("artifacts", messageOf(error));
          }
        }
      }
    })
    .catch((error) => {
      say("artifacts", messageOf(error));
    })
    .finally(() => {
      if (sink.scrollFd != null) {
        // The last line may still be waiting to be scrubbed whole.
        scrollback.flushScrollback(sink, say);
        try {
          fs.closeSync(sink.scrollFd);
        } catch {
          /* closed */
        }
        sink.scrollFd = null;
      }
      done();
    });
}

// ------------------------------------------------------------------ recording a shell

// `claude` typed into a shell is recorded like a launched run: from the moment it takes the
// foreground until the prompt comes back, into its own run folder, through a second mirror
// that starts from what the screen showed then.

/**
 * @param {Session} session
 * @param {string} runDir
 * @param {boolean} [scrubSecrets]
 * @returns {Promise<void>}
 */
function startRecording(session, runDir, scrubSecrets) {
  // stopRecording counts every start and stop: one that comes after this, even while the last
  // recording is still being written, leaves this one unpublished.
  const stopped = stopRecording(session);
  const seq = session.recSeq;
  let held = false;
  return stopped
    .then(() => {
      // The output is held until the recording is published, as a snapshot holds it: what came
      // while the mirror caught up, or while the screen was copied, would be in neither the screen
      // the recording starts from nor the recording.
      hold(session);
      held = true;
      return captureSynced(session);
    })
    .then(
      /** @returns {Promise<void>} */
      () =>
        new Promise((resolve) => {
          if (session.exited || sessions.get(session.id) !== session || session.recSeq !== seq) {
            resolve();
            return;
          }
          const mirror = newMirror(session.cols, session.rows);
          const serializer = new SerializeAddon();
          mirror.loadAddon(serializer);
          /** @type {Omit<Sink, keyof CaptureState>} */
          const files = {
            runDir,
            mirror,
            serializer,
            scrollFd: null,
            scrollBytes: 0,
            scrollFile: null,
            scrubSecrets: typeof scrubSecrets === "boolean" ? scrubSecrets : defaultScrubSecrets,
          };
          // attachCapture adds the rest.
          const rec = /** @type {Sink} */ (files);
          attachCapture(rec);
          rec.onDrain = () => relieve(session);
          // Seed with the screen as it is now, then publish the recording so later output lands in it.
          mirror.write(session.serializer.serialize({ scrollback: 0 }), () => {
            if (session.exited || sessions.get(session.id) !== session || session.recSeq !== seq) {
              try {
                rec.mirror.dispose();
              } catch {
                /* disposed */
              }
              resolve();
              return;
            }
            scrollback.openScrollback(rec, say);
            session.rec = rec;
            resolve();
          });
        }),
    )
    .finally(() => {
      if (held) unhold(session);
    });
}

/**
 * @param {Session} session
 * @returns {Promise<void>}
 */
function stopRecording(session) {
  session.recSeq = (session.recSeq || 0) + 1;
  const rec = session.rec;
  if (!rec) return Promise.resolve();
  session.rec = null;
  return new Promise((resolve) =>
    closeSink(rec, () => {
      rec.mirror.dispose();
      resolve();
    }),
  );
}

// ------------------------------------------------------------------ input

/**
 * @param {Session} session
 * @param {string} data
 */
function writeInput(session, data) {
  if (session.exited) return;
  session.term.write(data);
}

/**
 * Text that can only be read as text once pasted: line breaks become "\n", and every other control
 * byte goes, ESC and DEL included. With ESC gone no paste marker can survive, however it is nested
 * (`\x1b[20\x1b[201~1~` would collapse into a live end-of-paste with a one-pass strip), so
 * nothing after it can arrive as keystrokes: no Ctrl+C, no Enter that sends a draft.
 * @param {unknown} text
 */
function pasteSafe(text) {
  return String(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/**
 * Paste text the way a person would, then press Enter, unless `enter` is false (a draft to read first).
 * @param {Session} session
 * @param {string} text
 * @param {boolean} [enter]
 * @param {boolean} [lines] Without bracketed paste, type each line with its own Enter: only for
 *   a shell's first commands. Anything else gets one line, so an early line can't send half a
 *   prompt as a message of its own, or end a CLI and leave the rest to the shell behind it.
 */
function sendText(session, text, enter = true, lines = false) {
  if (session.exited) return;
  const clean = pasteSafe(text);
  if (session.mirror.modes.bracketedPasteMode) {
    writeInput(session, `\x1b[200~${clean}\x1b[201~`);
    if (enter) setTimeout(() => writeInput(session, "\r"), ENTER_AFTER_PASTE_MS);
  } else {
    const flat = lines ? clean.replace(/\n/g, "\r") : clean.replace(/\s*\n+\s*/g, " ");
    writeInput(session, enter ? `${flat}\r` : flat);
  }
}

/** Programs whose first lines are commands, each run on its own Enter. */
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "fish", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "osh", "ysh", "pwsh"]);

/**
 * Whether the terminal runs a shell itself (a workspace terminal), not a CLI: a shell given a
 * command with -c is running that command, and a copy's setup wrapper is one of those.
 * @param {Session} session
 */
function runsShell(session) {
  return SHELLS.has(path.basename(session.argv[0] || "").replace(/^-/, "")) && !session.argv.includes("-c");
}

/** @param {Paste} paste */
function clearPasteTimers(paste) {
  clearTimeout(paste.quietTimer);
  clearTimeout(paste.capTimer);
  clearTimeout(paste.settleTimer);
}

/** This host's own command line: what a terminal's process shows between fork and exec. */
let ownCmdline = "";
try {
  ownCmdline = fs.readFileSync("/proc/self/cmdline", "utf8");
} catch {
  /* not Linux: a copy's first prompt then waits for the CLI's output as usual */
}

/**
 * Whether the terminal was started through a copy's setup wrapper (src/core/copy-setup.ts
 * wrapForCopy), which runs the setup command and then `exec`s the CLI.
 * @param {Session} session
 */
function startsThroughSetup(session) {
  return session.argv[1] === "-c" && session.argv[3] === "vibeforge-setup";
}

/**
 * Whether the CLI hasn't started yet: the process is still the setup wrapper, or not yet anything
 * (between fork and exec it shows this host's own command line).
 * @param {Session} session
 */
function beforeCli(session) {
  let cmdline;
  try {
    cmdline = fs.readFileSync(`/proc/${session.pid}/cmdline`, "utf8");
  } catch {
    return false;
  }
  if (cmdline === ownCmdline) return true;
  const parts = cmdline.split("\0");
  return parts[1] === "-c" && parts[3] === "vibeforge-setup";
}

/**
 * Hold a first prompt until the program is ready for it: until it has printed something and then
 * gone quiet, or a cap. A CLI is ready once it has also turned bracketed paste on, its sign that
 * it reads pasted text now, or once it has held still for longer (PASTE_SETTLED_MS); one that is
 * silent while it starts is never typed into, as one silent for over three seconds was, each line
 * of the prompt then going in as a message of its own. Through a setup wrapper, that wait starts
 * only once the CLI itself has started: what the setup command prints, and how long it is quiet,
 * says nothing about the CLI.
 * @param {Session} session
 * @param {string} text
 */
function armPaste(session, text) {
  const shell = runsShell(session);
  let looking = false;
  const deliver = () => {
    if (paste.done || session.exited || looking) return;
    looking = true;
    // The screen's modes as of everything printed so far, not as of the last piece parsed.
    captureSynced(session).then(
      () => {
        looking = false;
        if (paste.done || session.exited) return;
        // Not ready yet: the next output looks again (notePasteActivity), or holding still, or the cap.
        if (!shell && !paste.capped && !paste.settled && !session.mirror.modes.bracketedPasteMode) return;
        paste.done = true;
        clearPasteTimers(paste);
        session.paste = null;
        sendText(session, paste.text, true, shell);
      },
      () => {
        looking = false;
      },
    );
  };
  /** @type {Paste} */
  const paste = { text, quietTimer: undefined, capTimer: undefined, settleTimer: undefined, done: false, waiting: false, capped: false, settled: false, shell, deliver };
  session.paste = paste;
  const startTimers = () => {
    paste.waiting = false;
    paste.quietTimer = setTimeout(deliver, PASTE_FIRST_OUTPUT_MS);
    paste.capTimer = setTimeout(() => {
      paste.capped = true;
      deliver();
    }, PASTE_MAX_WAIT_MS);
  };
  if (!startsThroughSetup(session) || !ownCmdline) {
    startTimers();
    return;
  }
  paste.waiting = true;
  const waitForCli = () => {
    if (paste.done || session.exited) return;
    if (beforeCli(session)) {
      paste.capTimer = setTimeout(waitForCli, SETUP_POLL_MS);
      return;
    }
    startTimers();
  };
  waitForCli();
}

/** @param {Session} session */
function notePasteActivity(session) {
  const paste = session.paste;
  if (!paste || paste.done || paste.waiting) return;
  clearTimeout(paste.quietTimer);
  paste.quietTimer = setTimeout(paste.deliver, PASTE_QUIET_MS);
  if (paste.shell) return;
  clearTimeout(paste.settleTimer);
  paste.settleTimer = setTimeout(() => {
    paste.settled = true;
    paste.deliver();
  }, PASTE_SETTLED_MS);
}

// ------------------------------------------------------------------ output batching

/** @param {Session} session */
function flush(session) {
  clearTimeout(session.flushTimer);
  session.flushTimer = undefined;
  // A batch always has its first chunk's number; the second test is for the checker.
  if (session.batch.length === 0 || session.batchFirst === null) return;
  const data = session.batch.join("");
  send({ event: "data", ptyId: session.id, data, first: session.batchFirst, seq: session.seq }, () => {
    session.unsent -= data.length;
    relieve(session);
  });
  session.batch = [];
  session.batchFirst = null;
}

// ------------------------------------------------------------------ flow control

/**
 * Output this terminal holds: not yet read by the app, or not yet parsed by a mirror.
 * @param {Session} session
 */
function pendingOf(session) {
  return session.unsent + session.pending + (session.rec ? session.rec.pending : 0);
}

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/** @param {Session} session */
function throttle(session) {
  if (session.paused || session.gone || pendingOf(session) <= PENDING_HIGH) return;
  if (session.tail.closing() || !alive(session.pid)) {
    session.gone = true;
    return;
  }
  session.paused = true;
  session.term.pause();
  // node-pty drops what is still unread 200 ms after the program exits. The tail hands that over
  // when node-pty hears the exit; this also catches a program reaped before node-pty heard it.
  session.pauseTimer = setInterval(() => {
    if (!session.tail.closing() && alive(session.pid)) return;
    session.gone = true;
    session.tail.drain();
    release(session);
  }, PAUSED_LOOK_MS);
}

/** @param {Session} session */
function relieve(session) {
  if (session.paused && pendingOf(session) < PENDING_LOW) release(session);
}

/** @param {Session} session */
function release(session) {
  clearInterval(session.pauseTimer);
  session.pauseTimer = undefined;
  if (!session.paused) return;
  session.paused = false;
  // A snapshot holding the output resumes it when it is done.
  if (session.holds) return;
  try {
    session.term.resume();
  } catch {
    /* the pty closed underneath us */
  }
}

/**
 * Stop reading a terminal's output for a moment, so nothing new reaches its mirror while a
 * snapshot is taken. Holds nest; flow control's own pause is left as it is.
 * @param {Session} session
 */
function hold(session) {
  session.holds = (session.holds || 0) + 1;
  if (session.holds > 1) return;
  // What the tail reads while held (the program ended) waits for the hold to end.
  session.tail.hold();
  if (session.paused) return;
  try {
    session.term.pause();
  } catch {
    /* the pty closed underneath us */
  }
}

/** @param {Session} session */
function unhold(session) {
  session.holds = Math.max(0, (session.holds || 0) - 1);
  if (session.holds > 0) return;
  session.tail.letGo();
  if (!session.paused) {
    try {
      session.term.resume();
    } catch {
      /* the pty closed underneath us */
    }
  }
  // An exit heard during the hold is finished now, after what it left.
  const finishing = session.afterHold;
  session.afterHold = undefined;
  if (finishing) finishing();
}

// ------------------------------------------------------------------ sessions

const ALLOWED_SPAWN_ENV = new Set([
  "OPENCODE_CONFIG_CONTENT",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "PI_CODING_AGENT_DIR",
  "PI_OFFLINE",
  "VIBEFORGE_LOCAL_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "GROK_HOME",
  "KIMI_CODE_HOME",
  "KIMI_SHARE_DIR",
  "COPILOT_HOME",
  "OMARCHY_AGENT_CLAUDE_HOME",
  "OMARCHY_AGENT_CODEX_HOME",
  "OMARCHY_AGENT_GROK_HOME",
  "VIBEFORGE_ACCOUNT_PIN_CLAUDE",
  "VIBEFORGE_ACCOUNT_PIN_CODEX",
  "VIBEFORGE_ACCOUNT_PIN_GEMINI",
  "VIBEFORGE_ACCOUNT_PIN_GROK",
  "VIBEFORGE_ACCOUNT_PIN_KIMI",
  "VIBEFORGE_ACCOUNT_PIN_COPILOT",
]);

/** @param {Extract<PtyRequest, { op: "spawn" }>} msg */
function spawnSession(msg) {
  const argv = Array.isArray(msg.argv) && msg.argv.length ? msg.argv.map(String) : [process.env.SHELL || "/bin/bash"];
  const cols = sizeOf(msg.cols, 120, MAX_COLS);
  const rows = sizeOf(msg.rows, 32, MAX_ROWS);
  const runDir = typeof msg.runDir === "string" && msg.runDir ? msg.runDir : null;
  const id = crypto.randomUUID();
  const ptyToken = crypto.randomBytes(24).toString("hex");
  // VIBEFORGE_PTY tells `vibeforge tell` which terminal it was typed in; VIBEFORGE_PTY_TOKEN authenticates it.
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  // What the terminal VibeForge was started from says about itself: this one is no tmux or screen
  // window (tmux would refuse to start in it, and its commands would reach that pane), and not that
  // terminal's size. node-pty drops these only when it is handed process.env itself, not a copy.
  for (const key of ["TMUX", "TMUX_PANE", "STY", "WINDOW", "WINDOWID", "TERMCAP", "COLUMNS", "LINES"]) delete env[key];
  if (msg.env && typeof msg.env === "object") {
    for (const [key, value] of Object.entries(msg.env)) {
      if (typeof key !== "string" || !ALLOWED_SPAWN_ENV.has(key)) continue;
      if (value === null) delete env[key];
      else if (typeof value === "string") env[key] = value;
    }
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "VibeForge";
  env.VIBEFORGE_PTY = id;
  env.VIBEFORGE_PTY_TOKEN = ptyToken;
  if (runDir) env.VIBEFORGE_RUN_DIR = runDir;
  const term = pty.spawn(argv[0], argv.slice(1), { name: "xterm-256color", cols, rows, cwd: msg.cwd, env });
  // The tail reads the output, the end included, into onData below; node-pty emits nothing before
  // this turn is over.
  const tail = attachTail(term, (data) => onData(data), {
    onClosing: () => {
      session.gone = true;
      release(session);
    },
    log,
  });
  const mirror = newMirror(cols, rows);
  const serializer = new SerializeAddon();
  mirror.loadAddon(serializer);
  /** @type {Omit<Session, keyof CaptureState>} */
  const fields = {
    id,
    ptyToken,
    pid: term.pid,
    cwd: msg.cwd,
    argv,
    runDir,
    term,
    tail,
    mirror,
    serializer,
    cols,
    rows,
    seq: 0,
    batch: [],
    batchFirst: null,
    flushTimer: undefined,
    exited: false,
    killTimers: [],
    paste: null,
    scrollFd: null,
    scrollBytes: 0,
    scrollFile: null,
    scrubSecrets: typeof msg.scrubSecrets === "boolean" ? msg.scrubSecrets : defaultScrubSecrets,
    rec: null,
    dirty: false,
    screen: null,
    changes: 0,
    stillTicks: 0,
    working: false,
    unsent: 0,
    paused: false,
    pauseTimer: undefined,
    gone: false,
    records: new StatusRecords(),
    holder: null,
    statusKey: "null",
    answers: 0,
  };
  // attachCapture adds the rest.
  const session = /** @type {Session} */ (fields);
  attachCapture(session);
  session.onDrain = () => {
    relieve(session);
    tellStatus(session);
  };
  listenForStatus(session);
  scrollback.openScrollback(session, say);
  sessions.set(id, session);

  /** @param {string} data */
  const onData = (data) => {
    session.seq += 1;
    if (session.batchFirst === null) session.batchFirst = session.seq;
    session.batch.push(data);
    session.unsent += data.length;
    captureWrite(session, data);
    scrollback.appendScrollback(session, data, say);
    if (session.rec) {
      captureWrite(session.rec, data);
      scrollback.appendScrollback(session.rec, data, say);
    }
    notePasteActivity(session);
    session.dirty = true;
    if (!session.flushTimer) session.flushTimer = setTimeout(() => flush(session), FLUSH_MS);
    throttle(session);
  };
  // node-pty reports the exit once the pty's stream has closed, and the tail has handed over what
  // was left in it by then (or keeps it while a snapshot holds the output: finish waits for that).
  term.onExit(({ exitCode, signal }) => finish(session, exitCode, signal));

  if (typeof msg.pasteInput === "string" && msg.pasteInput.trim()) armPaste(session, msg.pasteInput);
  return session;
}

/**
 * @param {Session} session
 * @param {number} exitCode
 * @param {number | undefined} signal
 */
function finish(session, exitCode, signal) {
  if (session.exited) return;
  // A snapshot holding the output has what the program left; the exit waits for it to be let go.
  if (session.holds) {
    session.afterHold = () => finish(session, exitCode, signal);
    return;
  }
  session.tail.drain();
  session.exited = true;
  session.gone = true;
  release(session);
  // A stopped terminal's leader is gone, but what it left in its session still gets the rest of
  // the steps until nothing is left. A terminal that ended on its own leaves its leftovers be, as
  // a closed terminal window does.
  if (!session.stopAt) for (const timer of session.killTimers) clearTimeout(timer);
  else {
    const left = waitForEmpty(session);
    draining.add(left);
    void left.then(() => draining.delete(left));
  }
  if (session.paste) clearPasteTimers(session.paste);
  flush(session);
  // A recording in progress is written before the exit is reported, so its run finds its files.
  session.closing = stopRecording(session)
    .then(() => /** @type {Promise<void>} */ (new Promise((resolve) => closeSink(session, resolve))))
    .then(() => {
      keepEndedScreen(session);
      send({ event: "exit", ptyId: session.id, exitCode: exitCode ?? null, signal: signal || null });
      sessions.delete(session.id);
      session.mirror.dispose();
      const waiters = session.exitWaiters || [];
      for (const wake of waiters) wake();
    });
}

/**
 * The screen an ended terminal left, kept for a while for a pane that attaches late (the mirror
 * has caught up: closeSink waited for it).
 * @param {Session} session
 */
function keepEndedScreen(session) {
  try {
    // Keep only the rendered screen for late attachments. Capturing session in the timeout
    // also pins its disposed mirror and every scrollback cell for another 30 seconds.
    const id = session.id;
    const timer = setTimeout(() => ended.delete(id), ENDED_KEEP_MS);
    timer.unref();
    ended.set(id, {
      ansi: liveScreen(session, SCROLLBACK_LINES),
      plain: recentText(session, 160),
      seq: session.seq,
      cols: session.cols,
      rows: session.rows,
      timer,
    });
  } catch (error) {
    say("ended", messageOf(error));
  }
}

/** @param {Session} session */
function killSession(session) {
  if (session.exited || session.stopAt) return;
  session.stopAt = Date.now();
  // What closing a terminal window does: hang up, then ask, then insist. The asking and insisting
  // reach every process still in the terminal, so one that ignores the hang-up (a nohup'd server,
  // a background job in a group of its own) doesn't outlive Stop.
  signalGroup(session.pid, "SIGHUP");
  session.killTimers.push(setTimeout(() => signalSession(session, "SIGTERM"), STOP_TERM_MS));
  session.killTimers.push(setTimeout(() => signalSession(session, "SIGKILL"), STOP_KILL_MS));
}

/** Coalesced /proc session map shared across concurrent stopping terminals within a 100 ms tick. */
let procSessionsCache = { at: 0, bySid: /** @type {Map<number, number[]>} */ (new Map()) };

/**
 * The processes still in a terminal's session, zombies aside. node-pty starts each terminal as a
 * session of its own, so this is everything started in it, background jobs included, but not a
 * program that left with setsid on purpose. Linux only (/proc); empty elsewhere.
 * @param {number} sid
 * @returns {number[]}
 */
function sessionMembers(sid) {
  const now = Date.now();
  if (now - procSessionsCache.at < 100) {
    return [...(procSessionsCache.bySid.get(sid) ?? [])];
  }
  /** @type {Map<number, number[]>} */
  const bySid = new Map();
  let names;
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      // Fields after the command name: state ppid pgrp session ...
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] !== "Z") {
        const memberSid = Number(fields[3]);
        const list = bySid.get(memberSid);
        if (list) list.push(Number(name));
        else bySid.set(memberSid, [Number(name)]);
      }
    } catch {
      /* gone already */
    }
  }
  procSessionsCache = { at: now, bySid };
  return [...(bySid.get(sid) ?? [])];
}

/**
 * Signal everything left in a terminal. Once its leader has exited only processes found in its
 * session are signalled, never the leader's pid on its own, which may belong to someone else by then.
 * @param {Session} session
 * @param {NodeJS.Signals} signal
 */
function signalSession(session, signal) {
  const members = sessionMembers(session.pid);
  if (members.length === 0) {
    if (!session.exited) signalGroup(session.pid, signal);
    return;
  }
  for (const pid of members) {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Resolves once a stopped terminal has nothing left in it, or once its last step has had time to
 * land; the steps that are still to come are then dropped.
 * @param {Session} session
 * @returns {Promise<void>}
 */
function waitForEmpty(session) {
  return new Promise((resolve) => {
    const look = () => {
      const over = !session.stopAt || Date.now() > session.stopAt + STOP_KILL_MS + 500;
      if (over || sessionMembers(session.pid).length === 0) {
        for (const timer of session.killTimers) clearTimeout(timer);
        resolve();
        return;
      }
      setTimeout(look, 100);
    };
    look();
  });
}

/**
 * @param {Session} session
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function waitForExit(session, timeoutMs) {
  if (session.exited) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    session.exitWaiters = session.exitWaiters || [];
    session.exitWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// ------------------------------------------------------------------ requests

/** @param {{ ptyId: string }} msg */
function need(msg) {
  const session = sessions.get(msg.ptyId);
  if (!session || session.exited) throw new Error("That session has ended.");
  return session;
}

/** @param {PtyRequest} msg */
async function handle(msg) {
  switch (msg.op) {
    case "spawn": {
      const session = spawnSession(msg);
      reply(msg, { ok: true, ptyId: session.id, pid: session.pid, ptyToken: session.ptyToken });
      return;
    }
    case "write":
      writeInput(need(msg), String(msg.data ?? ""));
      reply(msg, { ok: true });
      return;
    case "send":
      sendText(need(msg), String(msg.text ?? ""), msg.enter !== false);
      reply(msg, { ok: true });
      return;
    case "resize": {
      const session = sessions.get(msg.ptyId);
      if (session && !session.exited) {
        const cols = sizeOf(msg.cols, 2, MAX_COLS);
        const rows = sizeOf(msg.rows, 2, MAX_ROWS);
        if (cols !== session.cols || rows !== session.rows) {
          session.cols = cols;
          session.rows = rows;
          try {
            session.term.resize(cols, rows);
            session.mirror.resize(cols, rows);
            if (session.rec) session.rec.mirror.resize(cols, rows);
            session.reflowed = true;
          } catch {
            /* the pty closed underneath us */
          }
        }
      }
      reply(msg, { ok: true });
      return;
    }
    case "kill": {
      const session = sessions.get(msg.ptyId);
      if (session) killSession(session);
      reply(msg, { ok: true });
      return;
    }
    case "record": {
      const session = need(msg);
      if (typeof msg.runDir === "string" && msg.runDir) await startRecording(session, msg.runDir, msg.scrubSecrets);
      else await stopRecording(session);
      reply(msg, { ok: true });
      return;
    }
    case "scrub": {
      defaultScrubSecrets = msg.enabled === true;
      for (const session of sessions.values()) {
        session.scrubSecrets = defaultScrubSecrets;
        if (session.rec) session.rec.scrubSecrets = defaultScrubSecrets;
      }
      reply(msg, { ok: true });
      return;
    }
    case "snapshot": {
      const session = sessions.get(msg.ptyId);
      if (!session || session.exited) {
        // Ending now: its last screen is kept once its files are written.
        if (session?.closing) await session.closing;
        const last = ended.get(msg.ptyId);
        if (last) reply(msg, { ok: true, ansi: last.ansi, plain: last.plain, seq: last.seq, cols: last.cols, rows: last.rows, alive: false });
        else reply(msg, { ok: true, ansi: "", seq: 0, cols: 0, rows: 0, alive: false });
        return;
      }
      // The screen and the number it is sent with must agree: output that reached the mirror
      // after `seq` was read would be in the screen and then replayed on top of it by the pane. So
      // the output is held while the mirror catches up and the screen is read in the same turn.
      hold(session);
      flush(session);
      const seq = session.seq;
      captureSynced(session)
        .then(
          () => {
            reply(msg, {
              ok: true,
              ansi: liveScreen(session, SCROLLBACK_LINES),
              plain: recentText(session, 160),
              seq,
              cols: session.cols,
              rows: session.rows,
              alive: true,
            });
          },
          (error) => reply(msg, { ok: false, error: messageOf(error) }),
        )
        .finally(() => unhold(session));
      return;
    }
    case "screen": {
      // The last lines as text, for the phone and for reading a CLI's answer: no colours and no
      // scrollback, so none of the cost of serializing the whole buffer.
      const session = sessions.get(msg.ptyId);
      if (!session || session.exited) {
        reply(msg, { ok: true, plain: "", alive: false, ready: false });
        return;
      }
      captureSynced(session).then(
        () => reply(msg, { ok: true, plain: recentText(session, 160), alive: true, ready: takesPaste(session) }),
        (error) => reply(msg, { ok: false, error: messageOf(error) }),
      );
      return;
    }
    case "look": {
      const session = sessions.get(msg.ptyId);
      // One that doesn't hold still in time is shown as it is.
      if (session && !session.exited) await wholeFrame(session);
      if (!session || session.exited) {
        reply(msg, { ok: true, rows: [], solid: [], cursor: { row: 0, col: 0 }, alive: false, ready: false, status: null });
        return;
      }
      const { cursorX: col, cursorY: row } = session.mirror.buffer.active;
      reply(msg, { ok: true, ...viewport(session), cursor: { row, col }, alive: true, ready: takesPaste(session), status: session.records.current() });
      return;
    }
    case "press":
      reply(msg, { ok: true, pressed: await press(sessions.get(msg.ptyId), msg.key, msg.rows, msg.menu === true) });
      return;
    case "list":
      reply(msg, {
        ok: true,
        ptys: [...sessions.values()].map((session) => ({ ptyId: session.id, pid: session.pid, cwd: session.cwd, argv: session.argv })),
      });
      return;
    case "foreground": {
      const session = sessions.get(msg.ptyId);
      if (!session || session.exited) {
        reply(msg, { ok: true, known: false, argv: null, cwd: null });
        return;
      }
      try {
        const found = readForeground(session);
        reply(msg, { ok: true, known: true, argv: found ? found.argv : null, cwd: found ? found.cwd : null });
      } catch {
        reply(msg, { ok: true, known: false, argv: null, cwd: null });
      }
      return;
    }
    case "shutdown":
      await shutdown();
      reply(msg, { ok: true });
      return;
    default:
      // Not one the window sends: whatever came down the line.
      throw new Error(`Unknown op ${/** @type {{ op?: unknown }} */ (msg).op}`);
  }
}

// ------------------------------------------------------------------ working or quiet

/**
 * The last lines a person would read, including a little of what scrolled off the screen.
 * @param {Session} session
 * @param {number} maxLines
 */
function recentText(session, maxLines) {
  const buffer = session.mirror.buffer.active;
  const end = buffer.baseY + session.rows;
  const start = Math.max(0, end - maxLines);
  const lines = [];
  for (let index = start; index < end; index += 1) {
    const line = buffer.getLine(index);
    if (!line) continue;
    // A row that wraps onto the next keeps its trailing blanks, or the words either side of the wrap run together.
    const text = line.translateToString(!buffer.getLine(index + 1)?.isWrapped);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
}

/** @param {Session} session */
function screenRows(session) {
  const buffer = session.mirror.buffer.active;
  const rows = [];
  for (let index = 0; index < session.rows; index += 1) rows.push(buffer.getLine(buffer.baseY + index)?.translateToString(true) ?? "");
  return { rows, base: buffer.baseY };
}

const OPEN_MENU_ROW =
  /^[\s│┃|]*(?:[❯›>→▶●◉*•]\s+\d{1,2}[.)]\s+\S|[❯›>→▶]\s+(?:yes|no|allow|deny|reject|approve|cancel|trust and continue)\b)/i;
const ACTIVE_TURN_OR_BOX_ROW =
  /\besc to interrupt\b|^[\s│┃|]*[❯›>](?:[\s│┃|]*$|\s*(?:Ask Codex|Try "|Message |Press up to edit))/i;
const ROW_CLOCK = /\b\d+(?:[.,]\d+)?\s?(?:ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hrs?|hours?)\b|\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
const ROW_SPINNER = /[\u2800-\u28ff·✢✳✶✻✽◐◓◑◒◴◷◶◵⣾⣽⣻⢿⡿⣟⣯⣷]/gu;

/**
 * Whether an interactive menu stands at the bottom of the screen in place of an input box.
 * @param {readonly string[]} rows
 */
function hasOpenMenuRow(rows) {
  let seenNonBlank = 0;
  for (let index = rows.length - 1; index >= 0 && seenNonBlank < 18; index -= 1) {
    const row = (rows[index] ?? "").trimEnd();
    if (!row) continue;
    seenNonBlank += 1;
    if (ACTIVE_TURN_OR_BOX_ROW.test(row)) return false;
    if (OPEN_MENU_ROW.test(row)) return true;
  }
  return false;
}

/**
 * @param {string | undefined} row
 */
function withoutRowTicks(row) {
  if (!row) return "";
  return row.replace(ROW_CLOCK, "").replace(ROW_SPINNER, "").replace(/[ \t\u00a0]+/g, " ").trim();
}

/**
 * Rows whose text differs from the last look, allowing for lines that scrolled up since.
 * While an interactive prompt menu stands open, status-bar clock/spinner ticks alone don't keep
 * the terminal marked `working`.
 * @param {Session} session
 */
function changedRows(session) {
  if (!session.dirty) return 0;
  session.dirty = false;
  const now = screenRows(session);
  const before = session.screen;
  session.screen = now;
  // The first look, or the first since a resize reflowed everything, is only a baseline.
  if (!before || before.rows.length !== now.rows.length || session.reflowed) {
    session.reflowed = false;
    return 0;
  }
  const shift = now.base - before.base;
  const menuOpen = hasOpenMenuRow(now.rows);
  let changed = 0;
  for (let index = 0; index < now.rows.length; index += 1) {
    const cur = now.rows[index];
    const prev = before.rows[index + shift];
    if (cur === prev) continue;
    if (menuOpen && prev !== undefined && withoutRowTicks(cur) === withoutRowTicks(prev)) continue;
    changed += 1;
  }
  return changed;
}

setInterval(() => {
  for (const session of sessions.values()) {
    if (session.exited) continue;
    const changed = changedRows(session);
    if (changed > 0) {
      session.stillTicks = 0;
      session.changes += changed;
      if (!session.working && session.changes >= WORK_ROWS) {
        session.working = true;
        send({ event: "activity", ptyId: session.id, working: true });
      }
      continue;
    }
    session.stillTicks += 1;
    if (session.stillTicks < QUIET_TICKS) continue;
    session.changes = 0;
    if (session.working) {
      session.working = false;
      send({ event: "activity", ptyId: session.id, working: false });
    }
  }
}, ACTIVITY_TICK_MS).unref();

// ------------------------------------------------------------------ looking, and typing one key

/**
 * Whether the CLI itself is running (not a copy's setup command) and takes pasted text.
 * @param {Session} session
 */
function takesPaste(session) {
  return session.mirror.modes.bracketedPasteMode && !(startsThroughSetup(session) && beforeCli(session));
}

/**
 * Wait until the mirror shows what the terminal does: all its output so far, and a whole frame. A
 * CLI redraws between synchronized output on and off, often in several pieces, and half a frame
 * still shows the input box that an approval prompt is about to replace. False when it doesn't
 * hold still in time: the program floods its output, or stopped halfway through a frame.
 * @param {Session} session
 */
async function wholeFrame(session) {
  const until = Date.now() + FRAME_MOST_MS;
  do {
    await captureSynced(session);
    if (!session.pending && !session.holds && !session.mirror.modes.synchronizedOutputMode) return true;
  } while (!session.exited && Date.now() < until);
  return false;
}

/**
 * A row without the blanks at its end. A no-break space stays: Claude Code writes one after the
 * mark of its input box, and with nothing typed it is all that follows.
 * @param {string} text
 */
function cutBlanks(text) {
  let end = text.length;
  while (text[end - 1] === " ") end -= 1;
  return text.slice(0, end);
}

/**
 * One row of the screen as text, and the same with its faint words blanked out. Both have as many
 * characters up to any point, so a place in one is the same place in the other.
 * @param {IBufferLine | undefined} line
 * @param {IBufferCell} cell  Read into, over and over.
 */
function rowOf(line, cell) {
  let row = "";
  let solid = "";
  // Steps over the empty second cell of a wide character, as xterm does to make a line's text.
  for (let x = 0; line && x < line.length; x += cell.getWidth() || 1) {
    line.getCell(x, cell);
    const text = cell.getChars() || " ";
    row += text;
    solid += cell.isDim() ? " ".repeat(text.length) : text;
  }
  return { row: cutBlanks(row), solid: cutBlanks(solid) };
}

/**
 * The rows on screen now, without the scrollback, each with and without its faint words.
 * @param {Session} session
 */
function viewport(session) {
  const buffer = session.mirror.buffer.active;
  const cell = buffer.getNullCell();
  const read = Array.from({ length: session.rows }, (_, index) => rowOf(buffer.getLine(buffer.baseY + index), cell));
  return { rows: read.map(({ row }) => row), solid: read.map(({ solid }) => solid) };
}

/**
 * Type a key onto the screen it is meant for: `rows` are still there, one under the other and with
 * the cursor in them, and the program doesn't say it is blocked. An approval prompt that opened
 * since they were read would take the Enter as a yes, and Codex shows a message that was sent with
 * the same mark as its input box, so the rows alone don't say that the box is there. Whether it
 * was typed.
 * With `menu` the rows are such a prompt, from its question to its last answer, highlight included:
 * then a program may well say it is blocked, and have its cursor anywhere.
 * @param {Session | undefined} session
 * @param {string} key
 * @param {readonly string[]} rows
 * @param {boolean} menu
 */
async function press(session, key, rows, menu) {
  const wanted = rows.map((row) => row.trimEnd());
  // Blank rows are on any screen, so they don't say it is the right one.
  if (!session || session.exited || !(menu ? MENU_KEYS : PRESS_KEYS).has(key) || !wanted.some(Boolean)) return false;
  if (!(await wholeFrame(session)) || session.exited) return false;
  // Nothing is waited for from here to the write, so the screen that is checked is the one that gets the key.
  if (!menu && session.records.current()?.state === "blocked") return false;
  const shown = viewport(session).rows.map((row) => row.trimEnd());
  const { cursorY } = session.mirror.buffer.active;
  if (!shown.some((_, at) => (menu || (at <= cursorY && cursorY < at + wanted.length)) && wanted.every((row, index) => row === shown[at + index]))) return false;
  writeInput(session, key);
  return true;
}

// ------------------------------------------------------------------ what the program says about itself

/**
 * Keep what the programs in the terminal report about themselves (OSC 7501), and answer when one
 * asks whether anybody does. Only the session's own mirror listens: a recording has a second one,
 * which would answer again.
 * @param {Session} session
 */
function listenForStatus(session) {
  const { parser } = session.mirror;
  parser.registerOscHandler(7501, (data) => {
    if (data.trim() === "?") {
      session.answers += 1;
      if (session.answers <= MOST_ANSWERS) writeInput(session, STATUS_ANSWER);
    } else session.records.report(data, holderOf(session));
    return true;
  });
  // A shell with prompt marks begins its next prompt.
  parser.registerOscHandler(133, (data) => {
    if (/^A(?:;|$)/.test(data)) session.records.prompt();
    return false;
  });
  // A full reset, which xterm itself still has to do.
  parser.registerEscHandler({ final: "c" }, () => {
    session.records.clear();
    return false;
  });
}

/**
 * Tell the window when the terminal's status is another one. This runs after each piece of output
 * the mirror has read, not after each report: a program can report as fast as it can print.
 * @param {Session} session
 */
function tellStatus(session) {
  const status = session.records.current();
  const key = JSON.stringify(status);
  if (key === session.statusKey) return;
  session.statusKey = key;
  send({ event: "status", ptyId: session.id, status });
}

/**
 * Who holds the terminal, for its status records: the process group of the program in front, or
 * null for the terminal's own shell. While that can't be read (no /proc, no open files left) it is
 * the one known last, so that no record is dropped for it.
 * @param {Session} session
 * @param {number | null} [knownGroup]
 */
function holderOf(session, knownGroup) {
  try {
    const group = knownGroup === undefined ? foregroundGroup(session) : knownGroup;
    if (group !== null && group > 0) session.holder = group === session.pid && runsShell(session) ? null : group;
  } catch {
    /* as above */
  }
  return session.holder;
}

// ------------------------------------------------------------------ foreground program

/**
 * The process group in the terminal's foreground. Linux only (/proc); throws elsewhere.
 * @param {Session} session
 */
function foregroundGroup(session) {
  const stat = fs.readFileSync(`/proc/${session.pid}/stat`, "utf8");
  // Fields after the command name: state ppid pgrp session tty_nr tpgid ...
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[5]);
}

/**
 * The command line of whatever holds the terminal's foreground, when that isn't the process
 * VibeForge started: `claude` typed into a shell, say. Linux only (/proc); null elsewhere.
 * @param {Session} session
 * @param {number | null} [knownGroup]
 * @returns {{ tpgid: number, argv: string[] } | null}
 */
function readForegroundArgv(session, knownGroup) {
  const tpgid = knownGroup === undefined ? foregroundGroup(session) : knownGroup;
  if (tpgid === null || !(tpgid > 0) || tpgid === session.pid) return null;
  const argv = fs.readFileSync(`/proc/${tpgid}/cmdline`, "utf8").split("\0").filter(Boolean);
  if (!argv.length) return null;
  return { tpgid, argv };
}

/**
 * Current working directory of `tpgid` from `/proc`; null when unreadable or gone.
 * @param {number} tpgid
 * @returns {string | null}
 */
function readProcessCwd(tpgid) {
  try {
    return fs.readlinkSync(`/proc/${tpgid}/cwd`);
  } catch {
    return null;
  }
}

/**
 * @param {Session} session
 * @param {number | null} [knownGroup]
 * @returns {{ argv: string[], cwd: string | null } | null}
 */
function readForeground(session, knownGroup) {
  const found = readForegroundArgv(session, knownGroup);
  if (!found) return null;
  return { argv: found.argv, cwd: readProcessCwd(found.tpgid) };
}

setInterval(() => {
  for (const session of sessions.values()) {
    if (session.exited) continue;
    session.answers = 0;
    /** @type {number | null} */
    let group = null;
    try {
      group = foregroundGroup(session);
    } catch {
      group = null;
    }
    session.records.heldBy(holderOf(session, group));
    tellStatus(session);
    /** @type {{ tpgid: number, argv: string[] } | null} */
    let found = null;
    try {
      found = readForegroundArgv(session, group);
    } catch {
      found = null;
    }
    const cwd = found ? readProcessCwd(found.tpgid) : readProcessCwd(session.pid);
    const key = found ? `${found.tpgid}\0${cwd || ""}\0${found.argv.join("\0")}` : `shell\0${cwd || ""}`;
    if (key === (session.programKey || "")) continue;
    session.programKey = key;
    send({ event: "program", ptyId: session.id, argv: found ? found.argv : null, cwd });
  }
}, PROGRAM_POLL_MS).unref();

/** @type {Promise<void[]> | null} */
let shuttingDown = null;

function shutdown() {
  if (shuttingDown) return shuttingDown;
  const live = [...sessions.values()];
  for (const session of live) killSession(session);
  // Quitting waits for what each terminal left behind too: the host's timers end with it.
  shuttingDown = Promise.all([...live.map((session) => waitForExit(session, 6000).then(() => waitForEmpty(session))), ...draining]);
  return shuttingDown;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  /** @type {PtyRequest} What the window sends; anything else is refused in handle. */
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  Promise.resolve()
    .then(() => handle(msg))
    .catch((error) => {
      const text = messageOf(error);
      if (msg && msg.reqId) send({ reqId: msg.reqId, ok: false, error: text });
      else log("pty-host:", text);
    });
});

let leaving = false;

function exitAfterShutdown() {
  if (leaving) return;
  leaving = true;
  // No promise involved: whatever holds up the steps below, this still ends the host.
  setTimeout(() => process.exit(0), EXIT_DEADLINE_MS);
  shutdown().finally(() => setTimeout(() => process.exit(0), 50));
}

// The window's process died: its end of stdout is gone (EPIPE). Its end of stdin closing says the
// same, but the host doesn't wait for that.
process.stdout.on("error", () => {
  parentGone = true;
  exitAfterShutdown();
});
process.stderr.on("error", () => undefined);
process.stdin.on("end", exitAfterShutdown);
process.on("SIGTERM", exitAfterShutdown);
// The terminal VibeForge was started from closing: end the sessions properly (their run files
// written) rather than dying mid-write.
process.on("SIGHUP", exitAfterShutdown);
process.on("SIGINT", () => {
  /* Ctrl-C in the parent's terminal must not kill every session; the parent decides. */
});
process.on("uncaughtException", (error) => log("pty-host uncaught:", error && error.stack ? error.stack : String(error)));

// Which Node and libuv the host runs on, for the log: libuv 1.51 (Node 22) loses a program's last output.
send({ event: "ready", pid: process.pid, node: process.versions.node, uv: process.versions.uv });
