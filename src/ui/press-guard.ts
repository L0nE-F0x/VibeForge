// A list whose rows leave by themselves (the messages that wait) changes under the pointer and the
// keys: the next row takes the place of the one that went, and would get the press that was meant
// for that one, or the rest of a double press. So it takes no press for a moment after that.

/** How long a list that has just opened takes no press: the one that opened it may come twice. */
const OPENED_MS = 250;
/** How long it takes none after one that counted, and once something in it has gone. */
const CHANGED_MS = 400;

export class PressGuard {
  private quietUntil = Date.now() + OPENED_MS;
  private parts: ReadonlyArray<{ isConnected: boolean }> = [];
  /** The mouse button went down too soon. */
  private tooSoon = false;

  /** What the list holds after a change: its rows, and the buttons and texts in them. */
  look(parts: Iterable<{ isConnected: boolean }>): void {
    if (this.parts.some((part) => !part.isConnected)) this.quietUntil = Date.now() + CHANGED_MS;
    this.parts = [...parts];
  }

  /** A key on one of its buttons. One that is held presses it once. */
  readonly onKeyDown = (event: Pick<KeyboardEvent, "key" | "repeat" | "preventDefault">): void => {
    if ((event.key === "Enter" || event.key === " ") && (event.repeat || this.quiet())) event.preventDefault();
  };

  readonly onMouseDown = (): void => {
    this.tooSoon = this.quiet();
  };

  /** Whether a click counts. The mouse's does from when it went down, and only the first of a double click. */
  takes({ detail }: Pick<MouseEvent, "detail">): boolean {
    if (detail ? detail > 1 || this.tooSoon : this.quiet()) return false;
    this.quietUntil = Date.now() + CHANGED_MS;
    return true;
  }

  private quiet(): boolean {
    return Date.now() < this.quietUntil;
  }
}
