import { detectWaitingPrompt, numberedMenuOpen } from "../../shared/orchestrator-intel.js";

// A first prompt that starts with a command of the CLI's own ("/swarm build the…"), typed the way a
// person types it. On the command line, or pasted as soon as the screen goes quiet, Antigravity and
// Codex take the command for plain words, or drop it: Antigravity only knows its commands about two
// seconds after it starts, and its menu doesn't look again by itself. So: wait until the CLI takes
// input and asks nothing, type the command, see that its menu lists it (rub it out and try again
// until it does), then give it the rest. A question on the screen is a person's to answer, never ours.

export interface OpeningLine {
  /** "/swarm", as the CLI's own menu lists it. */
  command: string;
  /** What follows the command; may be many lines. */
  rest: string;
  /** Press Enter after it. Off leaves the command in the input for a person to finish. */
  enter: boolean;
}

export interface TypedStartIo {
  /** The last lines of the terminal as text. */
  screen(): Promise<string>;
  /** The CLI itself is running (not a copy's setup command) and takes pasted text. */
  ready(): Promise<boolean>;
  write(data: string): Promise<void>;
  /** Paste text, then press Enter unless `enter` is false. */
  paste(text: string, enter: boolean): Promise<void>;
  alive(): boolean;
  /** A person has typed something there that isn't sent yet. */
  personTyping(): boolean;
  sleep(ms: number): Promise<void>;
}

/**
 * "command": the CLI knew the command and has it. "plain": it never listed it, so the prompt went in
 * as plain words. "ended": the CLI closed first. "lost": it didn't get the prompt: its terminal couldn't be
 * read or typed into, took no typing, or a person began typing there.
 */
export type OpeningOutcome = "command" | "plain" | "ended" | "lost";

export const TYPED_START = {
  /** Between looks at the screen while waiting. */
  lookMs: 300,
  /** How long a typed command's menu may take to show. */
  menuMs: 900,
  /** Between two tries: Antigravity is still loading its commands. */
  againMs: 300,
  /** Tries before the prompt goes in as plain words, about 25 seconds in all. */
  tries: 14,
  /** How long other messages wait after it: the CLI shows it is working a moment later. */
  restMs: 2000,
};

const EDGE = /^[\s│┃|❯›>→▶*•]+|[\s│┃|]+$/g;

/**
 * Whether the CLI's command menu lists `command`: a row with its name and then, after a gap, what it
 * does ("> /swarm  Run a swarm of…", "→ swarm   [on|off]"). The command alone is only what was typed.
 */
export function commandListed(screen: string, command: string): boolean {
  const name = command.replace(/^\//, "").toLowerCase();
  return screen
    .split(/\r?\n/)
    .slice(-60)
    .some((line) => {
      const row = line.replace(EDGE, "").replace(/^\//, "").toLowerCase();
      return row.startsWith(name) && /^(?:\s{2,}|\t)\S/.test(row.slice(name.length));
    });
}

/** Looks in a row that find nothing in the way: a question about a new folder shows a moment after the first screen. */
const CALM_LOOKS = 3;

/**
 * Wait until the CLI takes input, asks nothing, and no person is typing. False once it has ended.
 * The screen may still be moving (Codex's welcome is animated), so it isn't waited on to hold still.
 */
async function settled(io: TypedStartIo, lookMs: number): Promise<boolean> {
  let calm = 0;
  while (io.alive()) {
    const screen = (await io.ready()) && !io.personTyping() ? await io.screen() : "";
    calm = screen.trim() && !detectWaitingPrompt(screen) && !numberedMenuOpen(screen) ? calm + 1 : 0;
    if (calm >= CALM_LOOKS) return true;
    await io.sleep(lookMs);
  }
  return false;
}

/** What the CLI made of the typed command: its menu lists it, it only stands in the input, or nothing shows it. */
async function taken(io: TypedStartIo, command: string, limits: typeof TYPED_START): Promise<"listed" | "typed" | "nowhere"> {
  let shown = false;
  for (let waited = 0; waited < limits.menuMs && io.alive(); waited += limits.lookMs) {
    await io.sleep(limits.lookMs);
    const screen = await io.screen();
    if (commandListed(screen, command)) return "listed";
    shown = screen.includes(command);
  }
  return shown ? "typed" : "nowhere";
}

export async function typeOpening(io: TypedStartIo, line: OpeningLine, limits: typeof TYPED_START = TYPED_START): Promise<OpeningOutcome> {
  let last: "typed" | "nowhere" = "nowhere";
  for (let tries = 0; ; tries += 1) {
    if (!(await settled(io, limits.lookMs))) return "ended";
    if (tries >= limits.tries) {
      // What was typed never showed: that is no input box, and Enter there could pick anything.
      if (last === "nowhere") return "lost";
      await io.paste([line.command, line.rest].filter(Boolean).join(" "), line.enter);
      return "plain";
    }
    await io.write(line.command);
    const found = await taken(io, line.command, limits);
    if (!io.alive()) return "ended";
    // A person's words are in the same input now: neither rubbed out nor sent for them.
    if (io.personTyping()) return "lost";
    if (found === "listed") break;
    last = found;
    await io.write("\x7f".repeat(line.command.length));
    await io.sleep(limits.againMs);
  }
  if (line.rest) {
    await io.write(" ");
    await io.sleep(limits.lookMs);
    if (io.personTyping()) return "lost";
    await io.paste(line.rest, line.enter);
  } else {
    await io.write(line.enter ? "\r" : " ");
  }
  return "command";
}
