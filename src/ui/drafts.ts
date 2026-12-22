import { useCallback, useEffect, useRef, useState } from "react";

// Unsaved edits and unsent messages, kept per thing (a chat, a task, an agent's brief) until
// they're saved, sent or discarded. Switching views or quitting doesn't lose them. Kept in
// localStorage, so they stay on this machine and survive a restart.

const PREFIX = "vf.draft.";
const memory = new Map<string, unknown>();
/** What is on screen now and holds a draft, told when seedDraft puts something in it from elsewhere. */
const watching = new Map<string, Set<(value: unknown) => void>>();

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function readDraft<T>(key: string): T | undefined {
  if (memory.has(key)) return memory.get(key) as T;
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as T;
    memory.set(key, value);
    return value;
  } catch {
    return undefined;
  }
}

function keepDraft(key: string, value: unknown): void {
  memory.set(key, value);
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage can be full or unavailable; memory still has it */
  }
}

/** Keep `value` as the draft under `key`: a form or message box starts from it, and one already open shows it. */
export function seedDraft<T>(key: string, value: T): void {
  keepDraft(key, value);
  for (const show of watching.get(key) ?? []) show(value);
}

/** Add `text` to the message draft under `key`, after a blank line when something is already written there. */
export function addToDraft(key: string, text: string): void {
  const held = readDraft<string>(key) ?? "";
  seedDraft(key, held.trim() ? `${held.trimEnd()}\n\n${text}` : text);
}

export function forgetDraft(key: string): void {
  memory.delete(key);
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    /* nothing to forget */
  }
}

/**
 * Like useState, for a form or a message box whose saved value is `base`. While the value differs
 * from `base` it is kept under `key`; the same key later starts from it. When `base` changes (a
 * save, or an edit elsewhere) and you hadn't touched it, the value follows. `discard` goes back to
 * `base`. A null key keeps nothing.
 */
export function useDraftState<T>(key: string | null, base: T): [T, (next: T | ((prev: T) => T)) => void, () => void] {
  const [value, setValue] = useState<T>(() => (key ? (readDraft<T>(key) ?? base) : base));
  const seen = useRef({ key, base });

  useEffect(() => {
    if (!key) return;
    const show = (next: unknown) => setValue(next as T);
    const watchers = watching.get(key) ?? new Set();
    watching.set(key, watchers.add(show));
    return () => {
      watchers.delete(show);
      if (!watchers.size && watching.get(key) === watchers) watching.delete(key);
    };
  }, [key]);

  useEffect(() => {
    const was = seen.current;
    seen.current = { key, base };
    if (was.key !== key) {
      setValue(key ? (readDraft<T>(key) ?? base) : base);
      return;
    }
    if (!same(was.base, base) && same(value, was.base)) {
      setValue(base);
      return;
    }
    if (!key) return;
    if (same(value, base)) forgetDraft(key);
    else keepDraft(key, value);
  }, [key, base, value]);

  const discard = useCallback(() => {
    if (key) forgetDraft(key);
    setValue(seen.current.base);
  }, [key]);

  return [value, setValue, discard];
}

/**
 * Whether the draft under `key` was already there when the editor opened: left from an earlier
 * visit (Esc, a crash, a restart), maybe long ago, while what it edits may have changed since. An
 * editor shows such a draft with Save and Discard, and doesn't save it on its own until the person
 * says so or goes on writing; `settle` says they did. Combine it with "there is something to save":
 * a draft that matches what is saved needs no word.
 */
export function useLeftDraft(key: string | null): [boolean, () => void] {
  const [state, setState] = useState(() => ({ key, left: Boolean(key && readDraft(key) !== undefined) }));
  let current = state;
  // Another thing opened in the same editor: decided again for its own draft, before anything shows.
  if (state.key !== key) {
    current = { key, left: Boolean(key && readDraft(key) !== undefined) };
    setState(current);
  }
  const settle = useCallback(() => setState((prev) => (prev.left ? { ...prev, left: false } : prev)), []);
  return [current.left, settle];
}

/**
 * Call after a save. An editor that saved on the way out (its view left, the app quitting) isn't
 * there to see what it saved match and let go of its draft, so it lets go here: otherwise a change
 * made elsewhere later would meet that old draft as "never saved" next time.
 */
export function useSavedAway(key: string | null): () => void {
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  return useCallback(() => {
    if (!here.current && key) forgetDraft(key);
  }, [key]);
}

/** How a field's edit is told apart from what is saved, when not as plain JSON (a name the core trims, say). */
export type EditRules<F> = { [K in keyof F]?: (value: F[K], saved: F[K]) => boolean };

function editedKeys<F extends object>(edits: Partial<F>): Array<keyof F> {
  return (Object.keys(edits) as Array<keyof F>).filter((field) => edits[field] !== undefined);
}

/** The edits that still differ from what is saved at all. One that matches lets go, so a later change made elsewhere shows. */
export function heldEdits<F extends object>(edits: Partial<F>, saved: F): Partial<F> {
  return Object.fromEntries(editedKeys(edits).filter((field) => !same(edits[field], saved[field])).map((field) => [field, edits[field]])) as Partial<F>;
}

/** The edits that a save would change something with: only these are sent, so a save leaves every other field as it is. */
export function changedEdits<F extends object>(edits: Partial<F>, saved: F, rules: EditRules<F> = {}): Partial<F> {
  return Object.fromEntries(
    editedKeys(edits)
      .filter((field) => {
        const differs = rules[field];
        return differs ? differs(edits[field] as F[typeof field], saved[field]) : !same(edits[field], saved[field]);
      })
      .map((field) => [field, edits[field]]),
  ) as Partial<F>;
}

export interface DraftEdits<F> {
  /** What is saved, with the person's changes over it: what the form shows. */
  fields: F;
  /** Only the fields the person changed that differ from what is saved: what a save sends. */
  changed: Partial<F>;
  /** There is something to save. */
  dirty: boolean;
  /** Changes left from an earlier visit are on screen: shown with Save and Discard, and not saved on their own. */
  restored: boolean;
  set: (patch: Partial<F>) => void;
  /** Back to what is saved. */
  discard: () => void;
  /** The person goes on with restored changes (Save on the notice): they count as theirs now. */
  keep: () => void;
  /** After a save. Saved on the way out, nobody is left to see the changes come back, so the draft lets go here. */
  saved: () => void;
}

const NO_EDITS = Object.freeze({});

/**
 * A form over a thing that is saved (a routine, an agent's settings, a skill). Only what the person
 * changes is held, over the thing as it is now: a change made elsewhere meanwhile (Viby, a list's
 * Pause, another computer) shows, and isn't undone by the next save. Kept under `key` like
 * useDraftState; a draft from before, which held the whole form, counts as edits to each field.
 */
export function useDraftEdits<F extends object>(key: string | null, saved: F, rules?: EditRules<F>): DraftEdits<F> {
  const [edits, setEdits] = useDraftState<Partial<F>>(key, NO_EDITS as Partial<F>);
  const [left, settle] = useLeftDraft(key);
  const changed = changedEdits(edits, saved, rules);
  const dirty = Object.keys(changed).length > 0;
  useEffect(() => {
    const held = heldEdits(edits, saved);
    if (Object.keys(held).length !== editedKeys(edits).length) setEdits(held);
  }, [edits, saved, setEdits]);
  const savedAway = useSavedAway(key);
  const fields = { ...saved } as F;
  for (const field of editedKeys(edits)) fields[field] = edits[field] as F[typeof field];
  return {
    fields,
    changed,
    dirty,
    restored: left && dirty,
    set: (patch) => {
      settle();
      setEdits((prev) => ({ ...prev, ...patch }));
    },
    discard: () => {
      settle();
      setEdits(NO_EDITS as Partial<F>);
    },
    keep: settle,
    saved: savedAway,
  };
}
