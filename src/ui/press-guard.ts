// A list whose rows come and go by themselves (the messages that wait) changes under the pointer and
// the keys: the next row takes the place of the one that went, and in a list that opened upwards a
// new one that of the last, and would get the press that was meant for it, or the rest of a double
// press. So it takes no press for a moment after that.

/** How long a list that has just opened takes no press: the one that opened it may come twice. */
const OPENED_MS = 250;
/** How long it takes none after one that counted, and once something in it has come or gone. */
const CHANGED_MS = 400;

export class PressGuard {
  private quietUntil = Date.now() + OPENED_MS;
  private parts: ReadonlySet<{ isConnected: boolean }> | null = null;
  /** The mouse button went down too soon. */
  private tooSoon = false;

  /** What the list holds after a change: its rows, and the buttons and texts in them. */
  look(parts: Iterable<{ isConnected: boolean }>): void {
    const before = this.parts;
    this.parts = new Set(parts);
    if (before && ([...before].some((part) => !part.isConnected) || [...this.parts].some((part) => !before.has(part)))) this.quietUntil = Date.now() + CHANGED_MS;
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
