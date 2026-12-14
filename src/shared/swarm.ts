// ZERG MODE: the sub-agents a coding CLI started, as a pane shows them beside its terminal. Read
// from the logs the CLI itself keeps on this machine (core/swarm-logs.ts); nothing is sent anywhere.

/** What a sub-agent did with a tool, so the window can say it in its own language. */
export type SwarmVerb = "read" | "edit" | "run" | "search" | "web" | "tool";

export interface SwarmEntry {
  /** The same for the same entry each time the log is read. */
  id: string;
  /** Its reasoning, its words, or a tool it used. */
  kind: "think" | "say" | "do";
  /** The words; for a tool, what it was used on (a file, a command, a pattern). */
  text: string;
  verb?: SwarmVerb;
  /** A tool that hasn't answered yet. */
  open?: boolean;
}

/** "stopped": it was cut off, or its CLI went quiet without it ever finishing. */
export type SwarmAgentState = "working" | "done" | "failed" | "stopped";

export interface SwarmAgent {
  id: string;
  /** What the CLI calls it: its short name or the few words it was launched with. */
  name: string;
  /** Its kind or nickname ("Explore", "Gibbs"), when that says something the name doesn't. */
  role: string | null;
  /** What it was asked to do, when the CLI keeps that readable. */
  task: string | null;
  model: string | null;
  state: SwarmAgentState;
  /** ms since the epoch. */
  startedAt: number;
  endedAt: number | null;
  /** The latest of what it did, oldest first. */
  entries: SwarmEntry[];
}

/** The sub-agents of the CLI in one terminal, in the order they were started. */
export interface Swarm {
  ptyId: string;
  agents: SwarmAgent[];
}
