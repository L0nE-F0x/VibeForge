// Shared window custom-event names and lightweight dispatch helpers so App.tsx and HelpPopover
// never pull lazy-loaded overlays (Tour, Switcher, Update, WhichOne, Orchestrator, Lockdown) into
// the initial entry bundle.

export const OPEN_ORCHESTRATOR_EVENT = "vibeforge:open-orchestrator";
export const SHOW_SHORTCUTS_EVENT = "vibeforge:shortcuts";
export const START_TOUR_EVENT = "vibeforge:start-tour";
export const SHOW_WHICH_ONE_EVENT = "vibeforge:which-one";
export const SHOW_UPDATE_EVENT = "vibeforge:update";
export const OPEN_SWITCHER_EVENT = "vibeforge:open-switcher";
export const OPEN_LOCKDOWN_EVENT = "vibeforge:open-lockdown";

export type TourKind = "short" | "full";

export function startTour(kind: TourKind = "short"): void {
  window.dispatchEvent(new CustomEvent<TourKind>(START_TOUR_EVENT, { detail: kind }));
}

/** Which tour a start event asked for. */
export function tourOf(event: Event): TourKind {
  return (event as CustomEvent<unknown>).detail === "full" ? "full" : "short";
}

export function showWhichOne(): void {
  window.dispatchEvent(new Event(SHOW_WHICH_ONE_EVENT));
}

export function showUpdate(): void {
  window.dispatchEvent(new Event(SHOW_UPDATE_EVENT));
}
