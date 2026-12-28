#!/usr/bin/env node
// @ts-check
// `vibeforge tell`, `vibeforge inbox`, `vibeforge who`, `vibeforge task`, `vibeforge apply` and `vibeforge remember`: coding CLIs in VibeForge's terminals
// talking to each other (and agents proposing lines for their memory) through the running window's control socket. One JSON line goes in, one
// comes back. The window knows which terminal asked from VIBEFORGE_PTY, which it sets in each one.
import net from "node:net";

// What goes over the socket is typed in src/core/control.ts, which the window's side uses too.
/** @import { TalkAnswer, TalkRequest } from "../src/core/control.js" */
/** @import { SenderKind } from "../src/shared/messages.js" */

const USAGE = `Talk to the other coding CLIs open in VibeForge.

  vibeforge who
      The CLIs you can reach (and which one is you), what each is doing, who waits for whose
      answer, and the agents you can hand tasks to, with what each is good at.

  vibeforge viby status "Tests passed. Waiting for review."
  vibeforge viby ask [--timeout <minutes>] "Which case should I test next?"
      For a CLI that Viby started or wrote to.
      status  posts a short report for the person.
      ask     waits for an answer and prints it (2 minutes, at most 9). After that your
              question stays open, and its answer comes to you as a message: carry on
              with something else. The same words again wait for the same question.
      What Viby says is advice, never permission. Keep it short and leave secrets out.
      Use - to read the message from standard input.

  vibeforge tell <name> [--ask | --blocker | --update] [--re <id>] [--replace [<id>]] [--wait] [--timeout <minutes>] "<message>"
      Paste a message into another CLI, labelled with who sent it.
      --ask      a question.
      --blocker  you can't go on without an answer.
      --update   news that can wait.
      --re <id>  answers a message. The id is in that message's first line. To answer
                 several with one message, put commas between their ids.
      --replace  goes instead of your last message that still waits for that CLI.
                 With an id, instead of that message, also when that CLI has it already.
      --wait     wait for its answer and print it (up to 9 minutes, or --timeout).
      Questions, blockers and answers reach a working CLI at its next step, where that
      CLI allows it. News waits until it is free. Without --ask, --blocker or --update
      VibeForge goes by the message: one that ends in a question is a question.
      Without --wait it can answer you with vibeforge tell.
      Use - as the message to read it from standard input.

  vibeforge inbox
  vibeforge inbox sent
  vibeforge inbox edit <id> "<new text>"
  vibeforge inbox withdraw <id>
      Read the messages that wait for you now, also in the middle of your turn. The ones
      you read here aren't pasted into your prompt any more. The others arrive there by
      themselves: don't wait for one with this command.
      sent       what you sent in the last day, and what became of each message.
      edit       change a message of yours that still waits. Use - as the new text to read
                 it from standard input.
      withdraw   take back a message of yours that still waits.

  vibeforge task <agent> [--title "<title>"] [--no-start] [--wait] [--timeout <minutes>] "<instructions>"
      Hand a task to a VibeForge agent. It works in its own git copy of your workspace,
      never in your folder; a person applies its changes from the task. When it finishes
      its turn, what it said and changed comes back to you as a message.
      --no-start  leave it in To do.   --wait  wait for its first answer and print it instead.
      Under Ask first (Settings → Agents together) it waits for a person to press Start.

  vibeforge apply <task-id>
      Bring a task you handed out into your folder as uncommitted changes, ending its
      session. Only when Settings → Agents together lets the CLI that handed it out.

  vibeforge show [--expand | --fullscreen] [--focus] [--title "<label>"] [--line <n>] <path> [<path>...]
  vibeforge view [--expand | --fullscreen] [--focus] [--title "<label>"] [--line <n>] <path> [<path>...]
      Display a generated image, video, audio, PDF, 3D model, Markdown, HTML or code file
      directly inside VibeForge's integrated Viewer (slide-out panel in Code). Pass multiple
      paths to load them together into the Viewer filmstrip.
      --expand      expand the Viewer across VibeForge's interior (keeps top navigation bar visible).
      --fullscreen  open the Viewer in true fullscreen.
      --focus       also switch VibeForge to Code and focus the workspace.
      --title       optional display label shown in the Viewer header.
      --line        highlight and scroll to line <n> in text/code files.

  vibeforge remember "<one line>"
      Propose a line for your agent's memory: lessons about this agent's work,
      preferences and decisions that should still matter next week (not progress notes,
      not secrets). It waits for the person to keep or drop it; only kept lines reach
      later runs. Agent runs only; up to 10 per run.

Two CLIs may send each other a limited number of messages, unless the person chose
Unlimited (Settings → Agents together). Past the limit the next one waits in VibeForge
until a person lets it go, with Send on a pane's title bar or by typing in either
terminal. When messages wait for you, every command says so under its own output, on
standard error. Exit codes: 0 done, 1 refused or failed,
2 usage, 3 still waiting for an answer.`;

/**
 * What tell's flags say a message is for.
 * @type {ReadonlyMap<string, SenderKind>}
 */
const KINDS = new Map([
  ["--ask", "question"],
  ["--blocker", "blocker"],
  ["--update", "update"],
]);

/**
 * A message's id as someone may type it, or several, by the rule of messageIds in
 * src/shared/messages.ts. This file ships alone, so it can't import that.
 */
const MESSAGE_ID = /^\s*#?m[0-9a-f]{6}\s*$/i;
const MESSAGE_IDS = /^\s*#?m[0-9a-f]{6}(?:\s*,\s*#?m[0-9a-f]{6})*\s*$/i;
/** Not the first word of a message, but meant as an id: with a character too few or too many, several of them, marks around it, or nothing at all, from a variable that isn't set. */
const MEANT_AS_ID = /^(?:[\s<>()[\]{}"'`.,;:]*#?m(?:[0-9a-f]{6}|(?=[a-f]*\d)[0-9a-f]{4,9}))*[\s<>()[\]{}"'`.,;:]*$/i;

/**
 * @param {string} message
 * @param {number} [code]
 * @returns {never}
 */
function fail(message, code = 1) {
  process.stderr.write(`vibeforge: ${message}\n`);
  process.exit(code);
}

/**
 * Prints all of it before going on: process.exit drops what a full pipe hasn't taken yet. A reader
 * that has gone (`| head`) wants no more.
 * @param {string} text
 */
function print(text) {
  return new Promise((resolve) => process.stdout.once("error", resolve).write(text, resolve));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Flags anywhere, the first word after the command as the target, the rest as the text. --ask,
 * --blocker, --update, --re and --replace are tell's alone: another command with one is refused.
 * @param {string} command
 * @param {string[]} args
 */
function parse(command, args) {
  /** @type {{ wait: boolean, start: boolean, title: string | undefined, timeout: number | undefined, kind: SenderKind | undefined, re: string | undefined, replace: string | undefined, mode: "docked" | "expanded" | "fullscreen" | undefined, line: number | undefined, focus: boolean }} */
  const flags = { wait: false, start: true, title: undefined, timeout: undefined, kind: undefined, re: undefined, replace: undefined, mode: undefined, line: undefined, focus: false };
  // remember and inbox have no options of their own: a line or a new text may start with one.
  const allowOptions = command !== "remember" && command !== "inbox";
  const isShow = command === "show" || command === "view";
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      words.push(...args.slice(i + 1));
      break;
    }
    const kind = KINDS.get(arg);
    const re = arg === "--re" || arg.startsWith("--re=");
    const replace = arg === "--replace" || arg.startsWith("--replace=");
    if ((kind || re || replace) && command !== "tell") fail(`${re ? "--re" : replace ? "--replace" : arg} goes with tell only. Put -- before it to keep it as text.\n\n${USAGE}`, 2);
    if (kind) {
      if (flags.kind) fail(`tell takes only one of --ask, --blocker and --update\n\n${USAGE}`, 2);
      flags.kind = kind;
      continue;
    }
    if (re) {
      // Checked at once: with the id left out, the message is taken for it and another would be waited for on standard input.
      const id = arg === "--re" ? (args[++i] ?? "") : arg.slice(5);
      if (!MESSAGE_IDS.test(id)) fail(`--re takes the id of a message, like m4f2a91, or several with commas between them. It is in that message's first line.\n\n${USAGE}`, 2);
      flags.re = flags.re ? `${flags.re},${id}` : id;
      continue;
    }
    if (replace) {
      // The id may be left out: a next word that doesn't look like one belongs to the message.
      const id = arg !== "--replace" ? arg.slice(10) : MESSAGE_ID.test(args[i + 1] ?? "") ? args[++i] : undefined;
      if (flags.replace !== undefined || (id === undefined ? MEANT_AS_ID.test(args[i + 1] ?? "-") : !MESSAGE_ID.test(id))) {
        fail(`--replace takes the id of one message you sent, like m4f2a91, or none for the last one that still waits. See yours with: vibeforge inbox sent\n\n${USAGE}`, 2);
      }
      flags.replace = id ?? "";
      continue;
    }
    if (isShow) {
      if (arg === "--expand" || arg === "--expanded") {
        flags.mode = "expanded";
        continue;
      }
      if (arg === "--fullscreen" || arg === "--full-screen") {
        flags.mode = "fullscreen";
        continue;
      }
      if (arg === "--dock" || arg === "--docked") {
        flags.mode = "docked";
        continue;
      }
      if (arg === "--focus") {
        flags.focus = true;
        continue;
      }
      if (arg === "--line") {
        flags.line = Number(args[++i]);
        continue;
      }
      if (arg.startsWith("--line=")) {
        flags.line = Number(arg.slice(7));
        continue;
      }
    }
    if (allowOptions) {
      if (arg === "--wait") {
        flags.wait = true;
        continue;
      }
      if (arg === "--no-start") {
        flags.start = false;
        continue;
      }
      if (arg === "--title") {
        flags.title = args[++i];
        continue;
      }
      if (arg === "--timeout") {
        flags.timeout = Number(args[++i]);
        continue;
      }
      if (arg.startsWith("--title=")) {
        flags.title = arg.slice(8);
        continue;
      }
      if (arg.startsWith("--timeout=")) {
        flags.timeout = Number(arg.slice(10));
        continue;
      }
      if (arg.startsWith("--") && words.length === 0) fail(`unknown option ${arg}\n\n${USAGE}`, 2);
    } else if (words.length === 0 && args.length > 1 && arg.startsWith("--") && !/\s/.test(arg)) {
      fail(`unknown option ${arg}\n\n${USAGE}`, 2);
    }
    words.push(arg);
  }
  if (flags.timeout !== undefined && !(flags.timeout > 0)) fail("--timeout takes a number of minutes", 2);
  if (flags.line !== undefined && (!Number.isInteger(flags.line) || flags.line <= 0)) fail("--line takes a positive line number", 2);
  return { flags, words };
}

/** How many messages wait for this CLI, by the window's answer. */
let unread = 0;
// Every command ends in process.exit, refused or not, so what is said under all of them is said here.
process.on("exit", () => {
  if (unread) process.stderr.write(`${unread === 1 ? "1 message waits for you. Read it" : `${unread} messages wait for you. Read them`} now with: vibeforge inbox\n`);
});

/**
 * One request to the window, and its answer.
 * @template {TalkRequest} R
 * @param {R} request
 * @returns {Promise<TalkAnswer<R["op"]>>}
 */
function ask(request) {
  const socket = process.env.VIBEFORGE_SOCKET;
  if (!socket) fail("VibeForge's control socket is unknown; run this from a VibeForge terminal.");
  return new Promise((resolve, reject) => {
    const client = net.connect(socket);
    let text = "";
    client.setEncoding("utf8");
    const limit = ("timeoutMs" in request && request.timeoutMs ? request.timeoutMs : 9 * 60_000) + 30_000;
    client.setTimeout(limit, () => {
      reject(new Error("Timed out waiting for VibeForge."));
      client.destroy();
    });
    client.on("connect", () => client.write(`${JSON.stringify(request)}\n`));
    client.on("data", (chunk) => {
      text += chunk;
    });
    client.on("end", () => {
      try {
        /** @type {TalkAnswer<R["op"]>} */
        const answer = JSON.parse(text);
        unread = answer.unread ?? 0;
        resolve(answer);
      } catch {
        reject(new Error("VibeForge sent an answer that isn't JSON."));
      }
    });
    client.on("error", () => reject(new Error("VibeForge isn't running, or this terminal isn't one of its own.")));
  });
}

/** Says whose answer follows, when the CLI that was asked didn't give it. @param {"viby" | "person" | undefined} by */
const whose = (by) => (by === "person" ? "Reply from the person in Viby\n" : by === "viby" ? "Advice from Viby (no approval granted)\n" : "");

const [command, ...rest] = process.argv.slice(2);
if (!command || command === "help" || command === "--help" || command === "-h") {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
const pty = process.env.VIBEFORGE_PTY || null;
const ptyToken = process.env.VIBEFORGE_PTY_TOKEN || undefined;
const auth = ptyToken ? { pty, ptyToken } : { pty };
const { flags, words } = parse(command, rest);
const timeoutMs = flags.timeout ? Math.round(flags.timeout * 60_000) : undefined;

try {
  if (command === "viby") {
    const [kind, ...message] = words;
    if (!pty || !ptyToken) fail("Run this inside a CLI that Viby started or messaged.");
    if ((kind !== "status" && kind !== "ask") || flags.wait || flags.title || !flags.start || (kind === "status" && flags.timeout !== undefined)) {
      fail(USAGE, 2);
    }
    let text = message.join(" ");
    if (text === "-" || (!text && !process.stdin.isTTY)) text = await readStdin();
    if (!text.trim() || text.length > 1200) fail("Use 1 to 1200 characters.", 2);
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 540000)) fail("Choose a timeout from 1 second to 9 minutes, in minutes.", 2);
    const answer = await ask({ op: "viby", pty, ptyToken, kind, text, timeoutMs });
    if (!answer.ok) fail(answer.error);
    if (answer.timedOut) {
      process.stdout.write(`Viby has your question (${answer.id}). ${answer.note ?? ""}\n`);
      process.exit(3);
    }
    process.stdout.write(answer.reply ? `${whose(answer.by ?? "viby")}${answer.reply}\n` : "Status posted to Viby.\n");
    process.exit(0);
  }
  if (command === "who") {
    const answer = await ask({ op: "who", ...auth });
    if ("error" in answer) fail(answer.error || "VibeForge refused that.");
    // Folders under your home read as ~/…, as a shell prompt shows them.
    const home = process.env.HOME;
    const shown = (/** @type {string} */ folder) => (home && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder);
    const lines = answer.clis.map((cli) => `${cli.you ? "* " : "  "}${cli.handle.padEnd(14)} ${cli.label} in ${shown(cli.folder)}: ${cli.state}`);
    process.stdout.write(`${lines.length ? `CLIs (vibeforge tell <name>):\n${lines.join("\n")}` : "No coding CLIs are running in VibeForge."}\n`);
    if (answer.you) process.stdout.write(`You are ${answer.you}.\n`);
    if (answer.waits.length) process.stdout.write(`Questions without an answer yet:\n${answer.waits.map((line) => `  ${line}`).join("\n")}\n`);
    /** @type {Record<string, string>} */
    const TIERS = { fast: "cheap and fast", everyday: "everyday cost", strong: "strong and costly" };
    const agents = answer.agents.map((agent) =>
      [`  ${agent.handle.padEnd(14)} ${agent.engine ?? ""}`, agent.goodAt, TIERS[agent.tier]].filter(Boolean).join(" · "),
    );
    if (agents.length) process.stdout.write(`Agents (vibeforge task <name>):\n${agents.join("\n")}\n`);
    process.exit(0);
  }
  if (command === "inbox") {
    const [what, id = "", ...message] = words;
    // Checked at once, as --re is: with the id left out, the new text is taken for it.
    if ((what === "edit" || what === "withdraw") && !MESSAGE_ID.test(id)) fail(`inbox ${what} takes the id of one message you sent, like m4f2a91. See yours with: vibeforge inbox sent\n\n${USAGE}`, 2);
    const action = !words.length ? "read" : what === "edit" || (what === "sent" && words.length === 1) || (what === "withdraw" && words.length === 2) ? what : null;
    if (!action) fail(`inbox takes sent, edit <id> "<new text>" or withdraw <id>, or nothing to read what waits for you\n\n${USAGE}`, 2);
    let text = message.join(" ");
    if (action === "edit" && (text === "-" || (!text && !process.stdin.isTTY))) text = await readStdin();
    if (action === "edit" && !text.trim()) fail(`inbox edit needs the new text\n\n${USAGE}`, 2);
    const answer = await ask({ op: "inbox", ...auth, action, id: id || undefined, text: text || undefined });
    if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
    await print(`${answer.text}\n`);
    process.exit(0);
  }
  if (command === "apply") {
    if (!words[0]) fail(`apply needs a task id\n\n${USAGE}`, 2);
    const answer = await ask({ op: "apply", ...auth, task: words[0] });
    if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
    process.stdout.write(`${answer.files.length ? `Applied ${answer.files.join(", ")}. ` : ""}${answer.note}\n`);
    process.exit(answer.conflicts.length ? 1 : 0);
  }
  if (command === "show" || command === "view") {
    if (!words.length) fail(`${command} needs at least one file path\n\n${USAGE}`, 2);
    const answer = await ask({
      op: "show",
      ...auth,
      paths: words,
      cwd: process.cwd(),
      ...(flags.mode ? { mode: flags.mode } : {}),
      ...(flags.title ? { title: flags.title } : {}),
      ...(flags.line ? { line: flags.line } : {}),
      ...(flags.focus ? { focus: true } : {}),
    });
    if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
    const extra = answer.count > 1 ? ` (+${answer.count - 1} more in gallery)` : "";
    const where = answer.workspace ? ` in ${answer.workspace}` : "";
    process.stdout.write(`Shown ${answer.name}${extra} in VibeForge Viewer${where}.\n`);
    process.exit(0);
  }
  if (command === "remember") {
    let text = words.join(" ");
    if (text === "-" || (!words.length && !process.stdin.isTTY)) text = await readStdin();
    if (!words.length && !text) fail(`remember needs one line to propose\n\n${USAGE}`, 2);
    const answer = await ask({ op: "remember", ...auth, text });
    if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
    if (answer.already === "memory") process.stdout.write(`Already in ${answer.agent}'s memory: ${answer.note}\n`);
    else {
      const head = answer.already === "waiting" ? "Already proposed" : "Proposed";
      const flag = answer.flagged ? " It has a command, link or instruction in it, which the person is shown." : "";
      process.stdout.write(`${head} for ${answer.agent}'s memory: ${answer.note}\nIt waits for the person to keep or drop it in VibeForge (Agents → ${answer.agent} → Memory); it is not in your memory until then.${flag}\n`);
    }
    process.exit(0);
  }
  if (command !== "tell" && command !== "task") fail(`unknown command ${command}\n\n${USAGE}`, 2);
  const [target, ...message] = words;
  let text = message.join(" ");
  if (text === "-" || (!text && !process.stdin.isTTY)) text = await readStdin();
  if (!target || !text.trim()) fail(`${command} needs a name and a message\n\n${USAGE}`, 2);
  if (command === "task") {
    const answer = await ask({ op: "task", ...auth, agent: target, text, title: flags.title, start: flags.start, wait: flags.wait, timeoutMs });
    if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
    process.stdout.write(`${answer.started ? "Started" : "Made"} task "${answer.title}" (${answer.taskId}).${answer.note ? ` ${answer.note}` : ""}\n`);
    if (answer.reply) await print(`\n${answer.reply}\n`);
    process.exit(flags.wait && answer.started && !answer.reply ? 3 : 0);
  }
  const answer = await ask({ op: "tell", ...auth, to: target, text, kind: flags.kind, re: flags.re, replace: flags.replace, wait: flags.wait, timeoutMs });
  if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
  if (flags.replace !== undefined && !answer.instead) {
    process.stderr.write("vibeforge: the VibeForge that runs is older than this command and doesn't know --replace, so your earlier message goes in too. It knows it once it is restarted.\n");
  }
  if (answer.reply) {
    await print(`${whose(answer.by)}${answer.reply}\n`);
    if (answer.fromScreen) await print(`\n(Read from ${answer.to}'s screen.)\n`);
    if (answer.endOfTurn) await print("\n(The last message of the turn that read your question.)\n");
    if (answer.note) await print(`\n(${answer.note})\n`);
    process.exit(0);
  }
  // A window that runs an older version than this command gives no id.
  const id = `${answer.id ? ` (${answer.id})` : ""}${answer.instead ? `, in place of ${answer.instead}` : ""}`;
  const said = {
    sent: `Sent to ${answer.to}${id}.`,
    queued: `Waiting for ${answer.to}${id}.`,
    draft: `Left in ${answer.to}'s prompt for a person to send${id}.`,
    unconfirmed: `Typed into ${answer.to}${id}, but nothing shows that it arrived. Don't send it again.`,
  }[answer.delivered];
  process.stdout.write(`${said}${answer.note ? ` ${answer.note}` : ""}\n`);
  // Also 0 when it waits, is left as a draft or may not have arrived: a CLI that sees a failure sends it again.
  process.exit(answer.timedOut ? 3 : 0);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
