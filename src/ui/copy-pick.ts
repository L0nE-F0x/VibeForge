import { useCallback, useMemo, useState } from "react";
import type { ReviewFile } from "../shared/api.js";

// Which files of a copy go in on Apply. A task's page, a run's Changes tab and Viby's copy sheet
// share it, so each ticks, unticks and sends the same way. The list comes from the main process
// (src/core/worktrees.ts copyReview), paired into renames the way Apply pairs them.

/** The review screen's file ticks (see DiffReview). */
export interface DiffSelection {
  picked: ReadonlySet<string>;
  /** Files an earlier Apply brought in, unchanged since: shown as applied, and unticked at first. */
  applied: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onPickAll: () => void;
  onPickNone: () => void;
}

export interface CopyPick {
  /** For DiffReview; undefined while there is no list. */
  selection: DiffSelection | undefined;
  /**
   * What Apply leaves out: every unticked file, both names of a rename. Undefined while there is no
   * list, so Apply leaves out only what was applied before.
   */
  skip: string[] | undefined;
  picked: number;
  total: number;
  /** Something unticked that wasn't applied before: Apply leaves it in the copy, and the copy stays. */
  partial: boolean;
  /** Nothing ticked: Apply would bring nothing in. */
  none: boolean;
}

const NO_FILES: ReviewFile[] = [];

const appliedOf = (files: readonly ReviewFile[]) => new Set(files.filter((file) => file.applied).map((file) => file.path));

const fileAppliedSig = (files: readonly ReviewFile[]) => files.map((file) => `${file.path}\0${file.applied ? 1 : 0}`).join("\n");

export function useCopyPick(files: readonly ReviewFile[] | null | undefined): CopyPick {
  const list = files ?? NO_FILES;
  const sig = fileAppliedSig(list);
  const [state, setState] = useState(() => ({
    files: list,
    sig,
    appliedMap: new Map(list.map((file) => [file.path, Boolean(file.applied)])),
    unticked: appliedOf(list) as ReadonlySet<string>,
  }));
  // Preserve manual unticked choices across refetches that return a new array identity for the same files;
  // only reset a path's tick when its `applied` state flips or when the review switches to a brand-new set.
  let current = state;
  if (state.sig !== sig) {
    const prevPaths = state.appliedMap;
    const overlapping = list.some((file) => prevPaths.has(file.path));
    const nextUnticked = new Set<string>();
    for (const file of list) {
      const wasKnown = overlapping && prevPaths.has(file.path);
      const prevApplied = prevPaths.get(file.path);
      if (wasKnown && prevApplied === Boolean(file.applied)) {
        if (state.unticked.has(file.path)) nextUnticked.add(file.path);
      } else if (file.applied) {
        nextUnticked.add(file.path);
      }
    }
    current = {
      files: list,
      sig,
      appliedMap: new Map(list.map((file) => [file.path, Boolean(file.applied)])),
      unticked: nextUnticked,
    };
    setState(current);
  } else if (state.files !== list) {
    current = { ...state, files: list };
    setState(current);
  }
  const { unticked } = current;

  const onToggle = useCallback(
    (path: string) =>
      setState((prev) => {
        const next = new Set(prev.unticked);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return { ...prev, unticked: next };
      }),
    [],
  );
  // Select all ticks what hasn't been applied yet; an applied file is ticked again only by hand.
  const onPickAll = useCallback(() => setState((prev) => ({ ...prev, unticked: new Set([...prev.unticked].filter((path) => prev.files.some((file) => file.applied && file.path === path))) })), []);
  const onPickNone = useCallback(() => setState((prev) => ({ ...prev, unticked: new Set(prev.files.map((file) => file.path)) })), []);

  const applied = useMemo(() => appliedOf(list), [list]);
  const picked = useMemo(() => new Set(list.filter((file) => !unticked.has(file.path)).map((file) => file.path)), [list, unticked]);
  const selection = useMemo(() => (files && list.length ? { picked, applied, onToggle, onPickAll, onPickNone } : undefined), [files, list, picked, applied, onToggle, onPickAll, onPickNone]);
  const skip = useMemo(() => (files ? list.filter((file) => unticked.has(file.path)).flatMap((file) => (file.oldPath ? [file.oldPath, file.path] : [file.path])) : undefined), [files, list, unticked]);
  return {
    selection,
    skip,
    picked: picked.size,
    total: list.length,
    partial: list.some((file) => unticked.has(file.path) && !file.applied),
    none: list.length > 0 && picked.size === 0,
  };
}
