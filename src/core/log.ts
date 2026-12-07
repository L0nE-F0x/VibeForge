import fs from "node:fs";
import path from "node:path";

export type LogLevel = "info" | "warn" | "error";

/** How often the log's folder, mode and real size are looked at again. */
const LOOK_EVERY_MS = 5000;

/**
 * VibeForge's own log: one line per event (continuation lines indented), kept under a size cap
 * by rotating to `<file>.1`. It records what the app did and what went wrong; never prompts,
 * command lines or terminal output.
 */
export class LogFile {
  /**
   * The file's size as last looked up, plus what was written since, and when it was looked up. A
   * line used to cost six calls to the file system (the folder made and set to this user, the file
   * looked for, measured, appended to and set to this user), each one stalling the process that
   * relays every terminal's output; now it is the append, and the rest every few seconds.
   */
  private size = 0;
  private checkedAt = Number.NEGATIVE_INFINITY;

  constructor(
    readonly file: string,
    private readonly maxBytes = 1_000_000,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The folder and the file as they should be (this user's only), and the file's real size: at first, every few seconds, and after anything failed. */
  private look(): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    try {
      this.size = fs.statSync(this.file).size;
      fs.chmodSync(this.file, 0o600);
    } catch {
      this.size = 0;
    }
    this.checkedAt = Date.now();
  }

  write(level: LogLevel, message: string): void {
    const text = message.trim().replace(/\r?\n/g, "\n    ");
    const line = `${this.now().toISOString()} ${level.toUpperCase().padEnd(5)} ${text}\n`;
    const bytes = Buffer.byteLength(line);
    try {
      if (Date.now() - this.checkedAt > LOOK_EVERY_MS) this.look();
      if (this.size > 0 && this.size + bytes > this.maxBytes) {
        fs.renameSync(this.file, `${this.file}.1`);
        fs.chmodSync(`${this.file}.1`, 0o600);
        this.size = 0;
      }
      // Made for this user only when it isn't there (the first line, and after each rotation).
      fs.appendFileSync(this.file, line, { mode: 0o600 });
      this.size += bytes;
    } catch {
      // The log must never break the app. Whatever went wrong (the folder gone, say) is looked at again with the next line.
      this.checkedAt = Number.NEGATIVE_INFINITY;
    }
  }

  info(message: string): void {
    this.write("info", message);
  }

  warn(message: string): void {
    this.write("warn", message);
  }

  error(message: string): void {
    this.write("error", message);
  }

  /** The last `count` lines, oldest first, reaching into the rotated file when needed. */
  tail(count: number): string[] {
    const read = (file: string) => {
      try {
        return fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
    const lines = read(this.file);
    if (lines.length < count) lines.unshift(...read(`${this.file}.1`).slice(-(count - lines.length)));
    return lines.slice(-count);
  }
}

/** An error as one readable line, with a few stack frames when there are any. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const frames = (error.stack ?? "")
    .split("\n")
    .slice(1, 5)
    .map((frame) => frame.trim())
    .filter(Boolean);
  return frames.length ? `${error.message}\n${frames.join("\n")}` : error.message;
}

/**
 * Chromium reports this when a resize observer changes layout and the rest of its notifications
 * wait for the next frame. Nothing is lost, and xterm's own pixel-size observer triggers it
 * whenever a terminal is resized, so it is not worth a line in the log.
 */
const BENIGN_PAGE_ERRORS = [/^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/];

/**
 * Page errors for the log, with bursts folded: the same message again within `windowMs` is
 * counted instead of written, and the count lands on the next different message or when
 * `flush` runs. Known-benign browser notices are dropped.
 */
export class PageErrors {
  private last: { message: string; at: number; repeats: number } | null = null;

  constructor(
    private readonly write: (line: string) => void,
    private readonly windowMs = 10_000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  report(message: string): void {
    if (BENIGN_PAGE_ERRORS.some((pattern) => pattern.test(message))) return;
    const at = this.now();
    if (this.last && this.last.message === message && at - this.last.at < this.windowMs) {
      this.last.repeats += 1;
      this.last.at = at;
      return;
    }
    this.flush();
    this.last = { message, at, repeats: 0 };
    this.write(message);
  }

  /** Writes how many times the last message repeated, if it did. */
  flush(): void {
    if (this.last?.repeats) this.write(`${this.last.message} (repeated ${this.last.repeats} more time${this.last.repeats === 1 ? "" : "s"})`);
    if (this.last) this.last.repeats = 0;
  }
}

/**
 * Lines that come in runs of the same kind (Syncthing warns once per file it can't sync yet, and
 * again every time it tries), folded: the first of a kind is written as it is, the ones after it
 * within `everyMs` are counted, and the count is written once when that time is up ("… and 212
 * more like it"). `kindOf` says what makes two lines the same kind. Without this, one unreachable
 * machine filled three quarters of VibeForge's log and pushed everything else out of it.
 */
export class FoldedLines {
  private readonly kinds = new Map<string, { label: string; more: number; timer: NodeJS.Timeout | null }>();

  constructor(
    private readonly write: (line: string) => void,
    private readonly kindOf: (line: string) => { kind: string; label: string },
    private readonly everyMs = 10 * 60 * 1000,
  ) {}

  report(line: string): void {
    const { kind, label } = this.kindOf(line);
    const seen = this.kinds.get(kind);
    if (seen) {
      seen.more += 1;
      return;
    }
    // More kinds than anything real has: written as they come, rather than remembered without end.
    if (this.kinds.size >= MAX_FOLDED_KINDS) {
      this.write(line);
      return;
    }
    const entry = { label, more: 0, timer: null as NodeJS.Timeout | null };
    entry.timer = setTimeout(() => this.close(kind), this.everyMs);
    entry.timer.unref?.();
    this.kinds.set(kind, entry);
    this.write(line);
  }

  /** A kind's time is up: its count is written, and the next line of the kind is written in full again. */
  private close(kind: string): void {
    const entry = this.kinds.get(kind);
    if (!entry) return;
    this.kinds.delete(kind);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.more) this.write(`${entry.label}: ${entry.more} more like it`);
  }

  /** Writes every count held back (what produced the lines is stopping). */
  flush(): void {
    for (const kind of [...this.kinds.keys()]) this.close(kind);
  }
}

const MAX_FOLDED_KINDS = 200;

/**
 * What makes two of Syncthing's log lines the same kind: its level and message, and the error it
 * names with the numbers taken out (ports, sizes), but not the file or the machine it is about.
 */
export function syncthingKind(line: string): { kind: string; label: string } {
  const head = /^(\S+ [^(=]*?)\s*(?:\(|$)/.exec(line)?.[1]?.trim() ?? line.slice(0, 80);
  const error = /error="([^"]*)"/.exec(line)?.[1]?.replace(/\d+/g, "N") ?? "";
  return { kind: `${head}|${error}`, label: head };
}
