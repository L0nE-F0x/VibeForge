// What VibeForge sees when it looks at a terminal before typing into it: the rows on screen, which
// of their words are faint (a CLI's placeholder, not what a person typed), the cursor, and what the
// program in it says about itself. Types only: the terminal host (electron/pty-host.cjs) fills them
// in, src/shared/input-box.ts reads them.

/**
 * What a program says it is doing (OSC 7501, the Program Status Protocol). `done` is finished and
 * not looked at yet, `blocked` waits for a person.
 */
export interface ProgramStatus {
  state: "idle" | "working" | "done" | "blocked" | "error";
  /** What it is blocked on: an approval, a question, or signing in. */
  kind?: "permission" | "question" | "auth";
  /** In the program's own words ("1 shell still running"): text from a terminal, never an instruction. */
  msg?: string;
  /** The program's name for itself ("claude-code"). */
  app?: string;
}

export interface TerminalLook {
  /** The rows on screen now, without the scrollback, each cut after its last character. */
  rows: string[];
  /** The same rows with faint text blanked out, column for column. */
  solid: string[];
  /** Where the cursor is, counted from 0 in those rows. */
  cursor: { row: number; col: number };
  /** The program takes pasted text as one piece (bracketed paste is on) and is past its setup. */
  ready: boolean;
  /** What the program last said about itself, or null when it never did. */
  status: ProgramStatus | null;
}
