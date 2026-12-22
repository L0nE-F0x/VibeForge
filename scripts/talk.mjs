#!/usr/bin/env node
// @ts-check
// `vibeforge tell`, `vibeforge who`, `vibeforge task`, `vibeforge apply` and `vibeforge remember`: coding CLIs in VibeForge's terminals
// talking to each other (and agents proposing lines for their memory) through the running window's control socket. One JSON line goes in, one
// comes back. The window knows which terminal asked from VIBEFORGE_PTY, which it sets in each one.
import net from "node:net";

// What goes over the socket is typed in src/core/control.ts, which the window's side uses too.
/** @import { TalkAnswers, TalkRequest } from "../src/core/control.js" */
/** @import { SenderKind } from "../src/shared/messages.js" */

const USAGE = `Talk to the other coding CLIs open in VibeForge.

  vibeforge who
      The CLIs you can reach (and which one is you), and the agents you can hand tasks to,
      with what each is good at.

  vibeforge viby status "Tests passed. Waiting for review."
  vibeforge viby ask [--timeout <minutes>] "Which case should I test next?"
      For a CLI Viby started or messaged in the open conversation.
      Status posts immediately. Ask waits for a reply here (2 minutes, at most 9).
      A reply is advice, never permission. Keep messages short and omit secrets.
      Use - to read the message from standard input.

  vibeforge tell <name> [--ask | --blocker | --update] [--re <id>] [--wait] [--timeout <minutes>] "<message>"
      Paste a message into another CLI, labelled with who sent it.
      --ask      a question.
      --blocker  you can't go on without an answer.
      --update   news that can wait.
      --re <id>  answers a message. The id is in that message's first line. To answer
                 several with one message, put commas between their ids.
      --wait     wait for its answer and print it (up to 9 minutes, or --timeout).
      Questions, blockers and answers reach a working CLI at its next step, where that
      CLI allows it. News waits until it is free. Without --ask, --blocker or --update
      VibeForge goes by the message: one that ends in a question is a question.
      Without --wait it can answer you with vibeforge tell.
      Use - as the message to read it from standard input.

  vibeforge task <agent> [--title "<title>"] [--no-start] [--wait] [--timeout <minutes>] "<instructions>"
      Hand a task to a VibeForge agent. It works in its own git copy of your workspace,
      never in your folder; a person applies its changes from the task. When it finishes
      its turn, what it said and changed comes back to you as a message.
      --no-start  leave it in To do.   --wait  wait for its first answer and print it instead.
      Under Ask first (Settings → Agents together) it waits for a person to press Start.

  vibeforge apply <task-id>
      Bring a task you handed out into your folder as uncommitted changes, ending its
      session. Only when Settings → Agents together lets the CLI that handed it out.

  vibeforge remember "<one line>"
      Propose a line for your agent's memory: lessons about this agent's work,
      preferences and decisions that should still matter next week (not progress notes,
      not secrets). It waits for the person to keep or drop it; only kept lines reach
      later runs. Agent runs only; up to 10 per run.

Two CLIs may send each other a limited number of messages before a person has to
press Enter on the next one (Settings → Agents together). Exit codes: 0 done,
1 refused or failed, 2 usage, 3 still waiting for an answer.`;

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
const MESSAGE_ID = /^\s*#?m[0-9a-f]{6}(?:\s*,\s*#?m[0-9a-f]{6})*\s*$/i;

/**
 * @param {string} message
 * @param {number} [code]
 * @returns {never}
 */
function fail(message, code = 1) {
  process.stderr.write(`vibeforge: ${message}\n`);
  process.exit(code);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Flags anywhere, the first word after the command as the target, the rest as the text. --ask,
 * --blocker, --update and --re are tell's alone: another command with one is refused.
 * @param {string} command
 * @param {string[]} args
 */
function parse(command, args) {
  /** @type {{ wait: boolean, start: boolean, title: string | undefined, timeout: number | undefined, kind: SenderKind | undefined, re: string | undefined }} */
  const flags = { wait: false, start: true, title: undefined, timeout: undefined, kind: undefined, re: undefined };
  // remember has no options of its own: its line may start with one.
  const allowOptions = command !== "remember";
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      words.push(...args.slice(i + 1));
      break;
    }
    const kind = KINDS.get(arg);
    const re = arg === "--re" || arg.startsWith("--re=");
    if ((kind || re) && command !== "tell") fail(`${re ? "--re" : arg} goes with tell only. Put -- before it to keep it as text.\n\n${USAGE}`, 2);
    if (kind) {
      if (flags.kind) fail(`tell takes only one of --ask, --blocker and --update\n\n${USAGE}`, 2);
      flags.kind = kind;
      continue;
    }
    if (re) {
      // Checked at once: with the id left out, the message is taken for it and another would be waited for on standard input.
      const id = arg === "--re" ? (args[++i] ?? "") : arg.slice(5);
      if (!MESSAGE_ID.test(id)) fail(`--re takes the id of a message, like m4f2a91, or several with commas between them. It is in that message's first line.\n\n${USAGE}`, 2);
      flags.re = flags.re ? `${flags.re},${id}` : id;
      continue;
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
  return { flags, words };
}

/**
 * One request to the window, and its answer.
 * @template {TalkRequest} R
 * @param {R} request
 * @returns {Promise<TalkAnswers[R["op"]]>}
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
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("VibeForge sent an answer that isn't JSON."));
      }
    });
    client.on("error", () => reject(new Error("VibeForge isn't running, or this terminal isn't one of its own.")));
  });
}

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
    const output = answer.reply ? (answer.by === "person" ? "Reply from the person in Viby" : "Advice from Viby (no approval granted)") + "\n" + answer.reply : "Status posted to Viby.";
    process.stdout.write(output + "\n");
    process.exit(0);
  }
  if (command === "who") {
    const answer = await ask({ op: "who", ...auth });
    if ("error" in answer) fail(answer.error || "VibeForge refused that.");
    // Folders under your home read as ~/…, as a shell prompt shows them.
    const home = process.env.HOME;
    const shown = (/** @type {string} */ folder) => (home && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder);
    const lines = answer.clis.map((cli) => `${cli.you ? "* " : "  "}${cli.handle.padEnd(14)} ${cli.label}${cli.working ? " (working)" : ""} in ${shown(cli.folder)}`);
    process.stdout.write(`${lines.length ? `CLIs (vibeforge tell <name>):\n${lines.join("\n")}` : "No coding CLIs are running in VibeForge."}\n`);
    if (answer.you) process.stdout.write(`You are ${answer.you}.\n`);
    /** @type {Record<string, string>} */
    const TIERS = { fast: "cheap and fast", everyday: "everyday cost", strong: "strong and costly" };
    const agents = answer.agents.map((agent) =>
      [`  ${agent.handle.padEnd(14)} ${agent.engine ?? ""}`, agent.goodAt, TIERS[agent.tier]].filter(Boolean).join(" · "),
    );
    if (agents.length) process.stdout.write(`Agents (vibeforge task <name>):\n${agents.join("\n")}\n`);
    process.exit(0);
  }
  if (command === "apply") {
    if (!words[0]) fail(`apply needs a task id\n\n${USAGE}`, 2);
    const answer = await ask({ op: "apply", ...auth, task: words[0] });
    if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
    process.stdout.write(`${answer.files.length ? `Applied ${answer.files.join(", ")}. ` : ""}${answer.note}\n`);
    process.exit(answer.conflicts.length ? 1 : 0);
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
    if (answer.reply) process.stdout.write(`\n${answer.reply}\n`);
    process.exit(flags.wait && answer.started && !answer.reply ? 3 : 0);
  }
  const answer = await ask({ op: "tell", ...auth, to: target, text, kind: flags.kind, re: flags.re, wait: flags.wait, timeoutMs });
  if (!answer.ok) fail(answer.error ?? "VibeForge refused that.");
  if (answer.reply) {
    process.stdout.write(`${answer.reply}\n`);
    if (answer.fromScreen) process.stdout.write(`\n(Read from ${answer.to}'s screen.)\n`);
    if (answer.endOfTurn) process.stdout.write("\n(The last message of the turn that read your question.)\n");
    if (answer.note) process.stdout.write(`\n(${answer.note})\n`);
    process.exit(0);
  }
  // A window that runs an older version than this command gives no id.
  const id = answer.id ? ` (${answer.id})` : "";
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
