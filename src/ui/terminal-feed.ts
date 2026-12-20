// How a pane's screen is fed from a terminal in the host: the snapshot first, then only the output
// newer than it, then the exit line once all of that is on screen. Kept apart from the xterm
// component so each step can be tried without a window.

export interface FeedData {
  data: string;
  seq: number;
}

export interface FeedExit {
  exitCode: number | null;
  signal: number | null;
}

export interface FeedSnapshot {
  ansi: string;
  seq: number;
  alive: boolean;
}

export interface FeedPorts {
  /**
   * Paint on the pane's screen; `done` once everything written so far is drawn. Throws when the
   * screen drops it (xterm's write buffer is past 50 MB: a flood while the window was hidden).
   */
  write(data: string, done?: () => void): void;
  /** Clear the screen, before it is painted again from a fresh snapshot. */
  reset(): void;
  snapshot(): Promise<FeedSnapshot>;
  /** The screen is up to date and following the terminal: fit it, focus it. */
  attached(): void;
  /** The terminal ended: with how, when that is known, after its last output. */
  ended(exit: FeedExit | null): void;
  /** A timer; returns how to cancel it. */
  later(run: () => void, ms: number): () => void;
}

/** Tries at a snapshot before the pane gives up on one and shows the output as it comes. */
export const SNAPSHOT_TRIES = 3;
/** Output held while a snapshot is on its way, in characters; past it the oldest goes (the snapshot has it). */
export const QUEUE_MAX = 8 * 1024 * 1024;
/** How often a screen that dropped output is asked whether it has caught up. */
const CATCH_UP_MS = 250;

export class PaneFeed {
  /** The last output on screen: -1 while the snapshot is on its way. */
  private seen = -1;
  private readonly queue: FeedData[] = [];
  private queued = 0;
  /** An exit heard before the screen was up to date, shown once it is. */
  private exit: FeedExit | null = null;
  /** The pane shows that the terminal ended; `told` once it also says how. */
  private over = false;
  private told = false;
  private resyncing = false;
  private disposed = false;
  private cancel: () => void = () => undefined;

  constructor(private readonly ports: FeedPorts) {}

  start(): void {
    this.attempt(1);
  }

  data(event: FeedData): void {
    if (this.disposed) return;
    if (this.seen < 0) {
      this.queue.push(event);
      this.queued += event.data.length;
      // A snapshot that takes long while the terminal floods holds this much at most.
      while (this.queued > QUEUE_MAX && this.queue.length > 1) this.queued -= this.queue.shift()!.data.length;
      return;
    }
    if (event.seq <= this.seen) return;
    this.seen = event.seq;
    this.paint(event.data);
  }

  exited(exit: FeedExit): void {
    if (this.disposed || this.told) return;
    if (this.seen < 0) {
      this.exit = exit;
      return;
    }
    this.end(exit);
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private end(exit: FeedExit | null): void {
    // An ended terminal whose exit is heard only afterwards still gets its line.
    if (this.over && (this.told || !exit)) return;
    this.over = true;
    if (exit) this.told = true;
    this.ports.ended(exit);
  }

  private attempt(tries: number): void {
    this.ports.snapshot().then(
      (snap) => this.apply(snap),
      () => {
        if (this.disposed) return;
        if (tries < SNAPSHOT_TRIES) {
          this.cancel = this.ports.later(() => this.attempt(tries + 1), 300 * tries);
          return;
        }
        // No screen to start from: show what comes from now on rather than holding it back for
        // ever, with the pane looking ended while its terminal runs.
        this.follow(0);
      },
    );
  }

  private apply(snap: FeedSnapshot): void {
    if (this.disposed) return;
    if (snap.ansi) this.paint(snap.ansi);
    // Too much for the screen even so: it starts over once it has caught up.
    if (this.resyncing) return;
    if (!snap.alive) {
      // Its last screen, when the host still had it, holds all its output; without one, the
      // output that came while the pane opened is all there is to show.
      this.replay(snap.ansi ? snap.seq : 0);
      this.seen = Number.MAX_SAFE_INTEGER;
      this.end(this.exit);
      return;
    }
    this.follow(snap.seq);
  }

  /** Output newer than `from` goes on screen, and from now on as it comes. */
  private follow(from: number): void {
    this.replay(from);
    if (this.resyncing) return;
    this.ports.attached();
    if (this.exit) this.end(this.exit);
  }

  private replay(from: number): void {
    let last = from;
    const held = this.queue.splice(0);
    this.queued = 0;
    for (const event of held) {
      // The screen dropped some: the fresh snapshot it asks for has the rest.
      if (this.resyncing) return;
      if (event.seq <= last) continue;
      last = event.seq;
      this.seen = last;
      this.paint(event.data);
    }
    this.seen = Math.max(this.seen, last);
  }

  private paint(data: string): void {
    if (this.resyncing) return;
    try {
      this.ports.write(data);
    } catch (error) {
      if (!/write data discarded/i.test(error instanceof Error ? error.message : String(error))) throw error;
      this.resync();
    }
  }

  /**
   * The screen dropped output: once it has drawn what it holds, it starts again from a fresh
   * snapshot, so it shows the terminal as it is instead of with a piece missing.
   */
  private resync(): void {
    if (this.resyncing) return;
    this.resyncing = true;
    this.seen = -1;
    const look = () => {
      if (this.disposed) return;
      try {
        this.ports.write("", () => {
          if (this.disposed) return;
          this.ports.reset();
          this.resyncing = false;
          this.attempt(1);
        });
      } catch {
        this.cancel = this.ports.later(look, CATCH_UP_MS);
      }
    };
    look();
  }
}
