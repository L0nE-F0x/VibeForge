// The JSON lines between the window (electron/supervisor.ts) and the terminal host
// (electron/pty-host.cjs, which reads these types through JSDoc), one object per line. Types
// only: the host runs as plain JavaScript without a build, so nothing here may exist at run time.

import type { ProgramStatus, TerminalLook } from "../src/shared/terminal-look.js";

/** What the window asks the host, without the reqId the request adds. */
export type PtyAsk =
  | { op: "spawn"; cwd: string; argv: string[]; env?: Record<string, string | null>; runDir: string | null; pasteInput: string | null; cols?: number; rows?: number; scrubSecrets?: boolean }
  | { op: "write"; ptyId: string; data: string }
  /** Paste text the way a person would, then press Enter unless `enter` is false. */
  | { op: "send"; ptyId: string; text: string; enter: boolean }
  | { op: "resize"; ptyId: string; cols: number; rows: number }
  | { op: "kill"; ptyId: string }
  /** Start recording a shell into a run folder, or (null) stop and write its files. */
  | { op: "record"; ptyId: string; runDir: string | null; scrubSecrets?: boolean }
  /** Update secret scrubbing for persisted scrollback/transcripts on running and future sessions. */
  | { op: "scrub"; enabled: boolean }
  | { op: "snapshot"; ptyId: string }
  /** The last lines as plain text, without serializing the scrollback. */
  | { op: "screen"; ptyId: string }
  /** The rows on screen, which of their words are faint, the cursor, and what the program says about itself. */
  | { op: "look"; ptyId: string }
  /**
   * Type Enter ("\r") or Alt+M ("\x1bm"), if these rows are still on screen, one under the other with the cursor in them, and the program isn't blocked.
   * With `menu` they are a prompt with its answers, wherever the cursor is, and it takes Enter, Up ("\x1b[A") and Down ("\x1b[B").
   */
  | { op: "press"; ptyId: string; key: string; rows: readonly string[]; menu?: boolean }
  | { op: "list" }
  | { op: "foreground"; ptyId: string }
  | { op: "shutdown" };

export type PtyOp = PtyAsk["op"];

/** A request as it goes down the line; its answer repeats the reqId. */
export type PtyRequest = PtyAsk & { reqId: string };

export interface PtySnapshot {
  ansi: string;
  plain: string;
  seq: number;
  cols: number;
  rows: number;
  alive: boolean;
}

/** What holds a terminal's foreground; argv is null when it is the process VibeForge started. */
export interface PtyForeground {
  argv: string[] | null;
  /** Where that program runs, which can differ from where the shell started. */
  cwd: string | null;
}

type Done = Record<never, never>;

/** What each request answers with when it worked, besides `ok: true`. */
export interface PtyAnswers {
  spawn: { ptyId: string; pid: number; ptyToken?: string };
  write: Done;
  send: Done;
  resize: Done;
  kill: Done;
  record: Done;
  scrub: Done;
  /**
   * A terminal that has ended answers with `alive: false`: with the screen it left for a little
   * while after (and the seq of its last output), then with an empty one and no `plain`.
   */
  snapshot: Omit<PtySnapshot, "plain"> & { plain?: string };
  /** `ready`: its CLI has started and takes pasted text. */
  screen: { plain: string; alive: boolean; ready?: boolean };
  /** A terminal that has ended answers with `alive: false` and no rows. */
  look: TerminalLook & { alive: boolean };
  /** False when the key wasn't typed. */
  press: { pressed: boolean };
  list: { ptys: Array<{ ptyId: string; pid: number; cwd: string; argv: string[] }> };
  /** `known: false` means the read failed, not that the shell is back. */
  foreground: PtyForeground & { known: boolean };
  shutdown: Done;
}

export type PtyFailure = { ok: false; error: string };

/** The answer to one request, or the reason it failed. */
export type PtyAnswer<Op extends PtyOp = PtyOp> = ({ ok: true } & PtyAnswers[Op]) | PtyFailure;

export type PtyReply<Op extends PtyOp = PtyOp> = PtyAnswer<Op> & { reqId: string };

export interface PtyData {
  ptyId: string;
  data: string;
  /** The seq of the first chunk in `data`; chunks are numbered from 1 in each terminal. */
  first: number;
  seq: number;
}

export interface PtyExit {
  ptyId: string;
  exitCode: number | null;
  signal: number | null;
}

/** The foreground program changed. */
export interface PtyProgram extends PtyForeground {
  ptyId: string;
}

/** A terminal's output started flowing steadily (working) or stopped (quiet). */
export interface PtyActivity {
  ptyId: string;
  working: boolean;
}

/** What the program in a terminal says about itself changed; null once it says nothing any more. */
export interface PtyStatus {
  ptyId: string;
  status: ProgramStatus | null;
}

/** What the host says on its own. "ready" comes first, once. */
export type PtyEvent =
  | { event: "ready"; pid: number; node?: string; uv?: string }
  | ({ event: "data" } & PtyData)
  | ({ event: "exit" } & PtyExit)
  | ({ event: "program" } & PtyProgram)
  | ({ event: "activity" } & PtyActivity)
  | ({ event: "status" } & PtyStatus);

/** Any line the host writes. */
export type PtyLine = PtyEvent | PtyReply;
