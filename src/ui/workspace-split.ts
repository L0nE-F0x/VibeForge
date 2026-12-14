// Side-by-side workspace viewing in Code mode: ordered list of workspaces shown together and
// their relative column widths. Pure functions, so every transition can be tested alone.

/** Most workspaces shown side by side at once, so columns stay readable. */
export const MAX_SPLIT_WORKSPACES = 4;

/** Narrowest fraction of the stage width a column can be dragged down to. */
export const MIN_COL_SHARE = 0.15;

export interface WorkspaceSplitState {
  /** The active (focused) workspace. Always in `splitIds` while side-by-side is active. */
  currentId: string | null;
  /** Ordered workspace ids shown side by side (2..MAX_SPLIT_WORKSPACES); empty in single view. */
  splitIds: string[];
  /** Relative column flex weights aligned with `splitIds`, summing to `splitIds.length`. */
  weights: number[];
}

export const EMPTY_SPLIT: WorkspaceSplitState = { currentId: null, splitIds: [], weights: [] };

export function equalWeights(count: number): number[] {
  return count >= 2 ? Array.from({ length: count }, () => 1) : [];
}

function normalizeWeights(weights: readonly number[], count: number): number[] {
  if (count < 2) return [];
  if (weights.length !== count || weights.some((value) => !Number.isFinite(value) || value <= 0)) return equalWeights(count);
  const sum = weights.reduce((total, value) => total + value, 0);
  if (sum <= 0) return equalWeights(count);
  return weights.map((value) => (value / sum) * count);
}

/** The workspace ids currently visible in Code, in left-to-right column order. */
export function visibleWorkspaceIds(state: WorkspaceSplitState, validIds: ReadonlySet<string>): string[] {
  const split: string[] = [];
  for (const id of state.splitIds) {
    if (validIds.has(id) && !split.includes(id)) split.push(id);
    if (split.length >= MAX_SPLIT_WORKSPACES) break;
  }
  if (split.length >= 2) return split;
  if (split.length === 1) return split;
  if (state.currentId && validIds.has(state.currentId)) return [state.currentId];
  return [];
}

/**
 * Drops workspaces that no longer exist, collapses back to single view when fewer than two stay
 * open, and ensures `currentId` points at a valid (and visible, while split) workspace.
 */
export function reconcileSplit(state: WorkspaceSplitState, validIds: ReadonlySet<string>, fallbackId: string | null): WorkspaceSplitState {
  const keptIds: string[] = [];
  const keptWeights: number[] = [];
  for (let i = 0; i < state.splitIds.length; i += 1) {
    const id = state.splitIds[i];
    if (!validIds.has(id) || keptIds.includes(id)) continue;
    keptIds.push(id);
    keptWeights.push(state.weights[i] ?? 1);
    if (keptIds.length >= MAX_SPLIT_WORKSPACES) break;
  }
  const safeFallback = fallbackId && validIds.has(fallbackId) ? fallbackId : null;
  if (keptIds.length >= 2) {
    const currentId = state.currentId && keptIds.includes(state.currentId) ? state.currentId : keptIds[0];
    const weights = normalizeWeights(keptWeights, keptIds.length);
    if (
      currentId === state.currentId &&
      keptIds.length === state.splitIds.length &&
      keptIds.every((id, index) => id === state.splitIds[index]) &&
      weights.length === state.weights.length &&
      weights.every((weight, index) => Math.abs(weight - state.weights[index]) < 1e-9)
    ) {
      return state;
    }
    return { currentId, splitIds: keptIds, weights };
  }
  const currentId = keptIds[0] ?? (state.currentId && validIds.has(state.currentId) ? state.currentId : safeFallback);
  if (currentId === state.currentId && state.splitIds.length === 0 && state.weights.length === 0) return state;
  return { currentId, splitIds: [], weights: [] };
}

/** Open these workspaces side by side (up to MAX_SPLIT_WORKSPACES), or alone when only one is given. */
export function openSideBySide(ids: readonly string[], preferredCurrentId?: string | null): WorkspaceSplitState {
  const unique: string[] = [];
  for (const id of ids) {
    if (id && !unique.includes(id)) unique.push(id);
    if (unique.length >= MAX_SPLIT_WORKSPACES) break;
  }
  if (unique.length === 0) return EMPTY_SPLIT;
  if (unique.length === 1) return { currentId: unique[0], splitIds: [], weights: [] };
  const currentId = preferredCurrentId && unique.includes(preferredCurrentId) ? preferredCurrentId : unique[0];
  return { currentId, splitIds: unique, weights: equalWeights(unique.length) };
}

/** Switch to a single workspace, closing side-by-side mode. */
export function selectSingleWorkspace(targetId: string): WorkspaceSplitState {
  return { currentId: targetId, splitIds: [], weights: [] };
}

/** Focus a workspace: keeps side-by-side open when it is already shown there, else opens it alone. */
export function focusSplitWorkspace(state: WorkspaceSplitState, targetId: string): WorkspaceSplitState {
  if (state.splitIds.length >= 2 && state.splitIds.includes(targetId)) {
    return state.currentId === targetId ? state : { ...state, currentId: targetId };
  }
  return selectSingleWorkspace(targetId);
}

/** Remove one workspace from side-by-side mode; the last one standing returns to single view. */
export function removeFromSplit(state: WorkspaceSplitState, targetId: string): WorkspaceSplitState {
  if (state.splitIds.length < 2) return state;
  const index = state.splitIds.indexOf(targetId);
  if (index < 0) return state;
  const remaining = state.splitIds.filter((id) => id !== targetId);
  const remainingWeights = state.weights.filter((_, i) => i !== index);
  if (remaining.length < 2) return { currentId: remaining[0] ?? null, splitIds: [], weights: [] };
  const nextCurrent = state.currentId === targetId ? remaining[Math.min(index, remaining.length - 1)] : state.currentId;
  return { currentId: nextCurrent, splitIds: remaining, weights: normalizeWeights(remainingWeights, remaining.length) };
}

/** Add a workspace beside what is currently shown, or focus it if already shown side by side. */
export function addWorkspaceToSplit(state: WorkspaceSplitState, targetId: string): { next: WorkspaceSplitState; limited: boolean } {
  if (state.splitIds.length >= 2) {
    if (state.splitIds.includes(targetId)) {
      return { next: state.currentId === targetId ? state : { ...state, currentId: targetId }, limited: false };
    }
    if (state.splitIds.length >= MAX_SPLIT_WORKSPACES) return { next: state, limited: true };
    const nextIds = [...state.splitIds, targetId];
    const baseWeights = normalizeWeights(state.weights, state.splitIds.length);
    return {
      next: { currentId: targetId, splitIds: nextIds, weights: normalizeWeights([...baseWeights, 1], nextIds.length) },
      limited: false,
    };
  }
  if (!state.currentId || state.currentId === targetId) {
    return { next: { currentId: targetId, splitIds: [], weights: [] }, limited: false };
  }
  return {
    next: { currentId: targetId, splitIds: [state.currentId, targetId], weights: [1, 1] },
    limited: false,
  };
}

/** Ctrl+Click on a workspace: toggles it in or out of side-by-side mode. */
export function toggleWorkspaceInSplit(state: WorkspaceSplitState, targetId: string): { next: WorkspaceSplitState; limited: boolean } {
  if (state.splitIds.length >= 2 && state.splitIds.includes(targetId)) {
    return { next: removeFromSplit(state, targetId), limited: false };
  }
  return addWorkspaceToSplit(state, targetId);
}

/**
 * Resize the seam between column `dividerIndex` and `dividerIndex + 1` by `deltaFraction` of the
 * stage's width (positive moves right), clamping each column to at least `minShare` of the stage.
 */
export function resizeSplitColumns(weights: readonly number[], dividerIndex: number, deltaFraction: number, minShare = MIN_COL_SHARE): number[] {
  if (dividerIndex < 0 || dividerIndex >= weights.length - 1) return [...weights];
  const normalized = normalizeWeights(weights, weights.length);
  const total = normalized.reduce((sum, value) => sum + value, 0);
  const pair = normalized[dividerIndex] + normalized[dividerIndex + 1];
  const minWeight = Math.min(pair * 0.45, total * minShare);
  const rawA = normalized[dividerIndex] + deltaFraction * total;
  const nextA = Math.min(pair - minWeight, Math.max(minWeight, rawA));
  const nextB = pair - nextA;
  const out = [...normalized];
  out[dividerIndex] = nextA;
  out[dividerIndex + 1] = nextB;
  return out;
}
