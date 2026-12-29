import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Deleted, LiveSession, NoteTarget, RunView } from "../shared/api.js";
import type { AttentionMark } from "./attention.js";
import { call, errorText } from "./api.js";
import { t as translate, useT } from "./i18n/index.js";
import { carve, covers, sameBox, type Box, type Layer } from "./floating.js";
import { isShortcut } from "./shortcuts.js";

// ------------------------------------------------------------------ routes

export type AgentTab = "chats" | "brief" | "memory" | "skills" | "folders" | "runs" | "settings";

export type Route =
  | { view: "home" }
  | { view: "agents"; agentId?: string; tab?: AgentTab; chatId?: string }
  | { view: "code"; workspaceId?: string; ptyId?: string }
  | { view: "chat"; chatId?: string }
  | { view: "tasks"; taskId?: string; ptyId?: string }
  | { view: "routines"; routineId?: string }
  | { view: "skills"; skillId?: string }
  | { view: "runs"; runId?: string; filter?: RunFilter }
  | { view: "orchestrator"; copyId?: string }
  | { view: "remote"; machineId?: string }
  | { view: "browser" }
  | { view: "settings"; section?: string };

export type RunFilter = "review" | "all" | "live";

export type ViewName = Route["view"];

interface Nav {
  route: Route;
  go: (route: Route) => void;
  /** Switch to a view where you left it: the same agent, chat, task or run. From inside it, back to its overview. */
  open: (view: ViewName) => void;
  /** Go somewhere without leaving the current place in the history. */
  replace: (route: Route) => void;
  back: () => void;
  forward: () => void;
}

const NavContext = createContext<Nav | null>(null);

function pushRoute(prev: Route[], route: Route): Route[] {
  if (JSON.stringify(prev[prev.length - 1]) === JSON.stringify(route)) return prev;
  return [...prev.slice(-30), route];
}

/** In each view with a list, what names the thing that is open. With none, the view shows its overview (components/Welcome.tsx). */
const OPEN_ITEM = { agents: "agentId", chat: "chatId", tasks: "taskId", routines: "routineId", skills: "skillId", runs: "runId", remote: "machineId" } as const;

/** The same view with nothing open in it. A view without a list, or one already on its overview, stays as it is. */
export function overviewOf(route: Route): Route {
  const item = OPEN_ITEM[route.view as keyof typeof OPEN_ITEM];
  if (!item || !(route as Record<string, unknown>)[item]) return route;
  return (route.view === "runs" && route.filter ? { view: "runs", filter: route.filter } : { view: route.view }) as Route;
}

const VIEWS: ViewName[] = ["home", "agents", "code", "chat", "tasks", "routines", "skills", "runs", "orchestrator", "remote", "browser", "settings"];
const NAV_KEY = "vf.nav";
const LAST_VERSION_KEY = "vf.lastVersion";

/** A route this page could have made: a saved one, or one handed back by the tray or a notification. */
export function isRoute(value: unknown): value is Route {
  if (!value || typeof value !== "object") return false;
  const route = value as Record<string, unknown>;
  return VIEWS.includes(route.view as ViewName) && Object.entries(route).every(([key, item]) => key === "view" || item === undefined || typeof item === "string");
}

function readLeft(saved: unknown): Array<[ViewName, Route]> {
  if (!saved || typeof saved !== "object") return [];
  const raw = (saved as { left?: unknown }).left;
  return Array.isArray(raw) ? raw.filter((entry): entry is [ViewName, Route] => Array.isArray(entry) && isRoute(entry[1]) && entry[1].view === entry[0]) : [];
}

/**
 * Point the next window start at Home while preserving where each other view was left. A view with a
 * list still opens on its overview then, as on any start (see loadNav).
 * Called right before restarting for an update so the window opens on the Home screen.
 */
export function openHomeOnNextStart(
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): void {
  if (!storage) return;
  let left: Array<[ViewName, Route]> = [];
  try {
    left = readLeft(JSON.parse(storage.getItem(NAV_KEY) ?? "null"));
  } catch {
    left = [];
  }
  try {
    storage.setItem(NAV_KEY, JSON.stringify({ route: { view: "home" }, left }));
  } catch {
    /* storage can be unavailable */
  }
}

/**
 * Records the running app version and returns true when this profile just moved from another
 * recorded version (e.g. an update applied outside the in-app Restart button), so the window
 * opens on Home.
 */
export function landOnHomeAfterUpdate(
  version: string,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): boolean {
  if (!storage || !version) return false;
  let previous: string | null = null;
  try {
    previous = storage.getItem(LAST_VERSION_KEY);
    storage.setItem(LAST_VERSION_KEY, version);
  } catch {
    return false;
  }
  return Boolean(previous && previous !== version);
}

/** Set for as long as this window lives: a reload or unlocking VibeForge finds it, a new start doesn't. */
const STARTED_KEY = "vf.started";

/**
 * Where the window opens: the view that was open, and where each view was left. After a reload (a
 * page that crashed) or App Lock, that is the very agent, run or task you were on. A new start opens
 * the same view, but on its overview: nobody lands inside something they didn't choose this time.
 */
export function loadNav(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
  session: Pick<Storage, "getItem"> | null = typeof sessionStorage === "undefined" ? null : sessionStorage,
): { route: Route; left: Array<[ViewName, Route]> } {
  try {
    const saved = JSON.parse(storage?.getItem(NAV_KEY) ?? "null") as { route?: unknown; left?: unknown } | null;
    const place = { route: isRoute(saved?.route) ? saved.route : ({ view: "home" } as Route), left: readLeft(saved) };
    if (session?.getItem(STARTED_KEY)) return place;
    return { route: overviewOf(place.route), left: place.left.map(([view, route]) => [view, overviewOf(route)]) };
  } catch {
    return { route: { view: "home" }, left: [] };
  }
}

/**
 * Where a rail button (or its Ctrl+number) leads: where the view was left, or, when you are in it
 * already, its overview.
 */
export function viewRoute(view: ViewName, here: Route, left: ReadonlyMap<ViewName, Route>): Route {
  if (here.view === view && view in OPEN_ITEM) return overviewOf(here);
  return left.get(view) ?? ({ view } as Route);
}

export function NavProvider({ children }: { children: ReactNode }) {
  const saved = useRef<ReturnType<typeof loadNav> | null>(null);
  saved.current ??= loadNav();
  // Behind you, and ahead of you after going back. Going somewhere new drops what was ahead.
  const [history, setHistory] = useState<{ stack: Route[]; ahead: Route[] }>(() => ({ stack: [saved.current!.route], ahead: [] }));
  const route = history.stack[history.stack.length - 1];
  // Code stays mounted and keeps its own workspace, so it isn't remembered here.
  const left = useRef(new Map<ViewName, Route>(saved.current.left));
  useEffect(() => {
    try {
      sessionStorage.setItem(STARTED_KEY, "1");
    } catch {
      /* storage can be unavailable; a reload then opens overviews too */
    }
  }, []);
  useLayoutEffect(() => {
    if (route.view !== "code") left.current.set(route.view, route);
    try {
      localStorage.setItem(NAV_KEY, JSON.stringify({ route: route.view === "code" ? { view: "code" } : route, left: [...left.current] }));
    } catch {
      /* storage can be unavailable; the next launch opens Home */
    }
  }, [route]);
  const visit = useCallback((to: (here: Route) => Route) => {
    setHistory((prev) => {
      const stack = pushRoute(prev.stack, to(prev.stack[prev.stack.length - 1]));
      return stack === prev.stack ? prev : { stack, ahead: [] };
    });
  }, []);
  const go = useCallback((next: Route) => visit(() => next), [visit]);
  const open = useCallback((view: ViewName) => visit((here) => viewRoute(view, here, left.current)), [visit]);
  const replace = useCallback((next: Route) => setHistory((prev) => ({ ...prev, stack: [...prev.stack.slice(0, -1), next] })), []);
  const back = useCallback(
    () =>
      setHistory((prev) =>
        prev.stack.length > 1 ? { stack: prev.stack.slice(0, -1), ahead: [prev.stack[prev.stack.length - 1], ...prev.ahead].slice(0, 30) } : prev,
      ),
    [],
  );
  const forward = useCallback(
    () => setHistory((prev) => (prev.ahead.length ? { stack: [...prev.stack, prev.ahead[0]], ahead: prev.ahead.slice(1) } : prev)),
    [],
  );
  const value = useMemo(() => ({ route, go, open, replace, back, forward }), [route, go, open, replace, back, forward]);
  return <NavContext.Provider value={value}>{children}</NavContext.Provider>;
}

export function useOptionalNav(): Nav | null {
  return useContext(NavContext);
}

export function useNav(): Nav {
  const nav = useContext(NavContext);
  if (!nav) throw new Error("useNav outside NavProvider");
  return nav;
}

/**
 * A remembered place can point at something deleted since. Once the view's list has loaded, if
 * the route names something missing, open the view without it instead of an empty page.
 */
export function useDropMissing(loaded: boolean, missing: boolean, bare: Route): void {
  const { replace } = useNav();
  const checked = useRef(false);
  useEffect(() => {
    if (checked.current || !loaded) return;
    checked.current = true;
    if (missing) replace(bare);
  });
}

/** Where a run lives: its chat, its task, its pane, or the run page. */
export function routeForRun(run: Pick<RunView, "id" | "origin" | "agentId" | "chatId" | "taskId" | "workspaceId" | "live" | "ptyId">, preferReview = false): Route {
  if (preferReview) return { view: "runs", runId: run.id };
  if (run.origin === "agent-chat" && run.agentId && run.chatId) return { view: "agents", agentId: run.agentId, tab: "chats", chatId: run.chatId };
  if (run.origin === "chat" && run.chatId) return { view: "chat", chatId: run.chatId };
  if (run.origin === "task" && run.taskId) return { view: "tasks", taskId: run.taskId };
  if (run.origin === "code" && run.live && run.workspaceId) return { view: "code", workspaceId: run.workspaceId, ptyId: run.ptyId ?? undefined };
  return { view: "runs", runId: run.id };
}

/** A task page follows the latest run. Never substitute it for a different historical record. */
export function homeReviewRoute(run: Pick<RunView, "id" | "origin" | "taskId" | "status">, reviewTasks: ReadonlyMap<string, string | undefined>): Route {
  if (run.origin === "task" && run.status !== "running" && run.taskId && reviewTasks.get(run.taskId) === run.id) {
    return { view: "tasks", taskId: run.taskId };
  }
  return { view: "runs", runId: run.id };
}

/** Where a terminal that wants you is: its chat, its task, its pane in Code, or its run. */
export function routeForMark(mark: AttentionMark | (LiveSession & Pick<AttentionMark, "attention">), stillLive: boolean): Route {
  if (mark.origin === "agent-chat" && mark.agentId && mark.chatId) return { view: "agents", agentId: mark.agentId, tab: "chats", chatId: mark.chatId };
  if (mark.origin === "chat" && mark.chatId) return { view: "chat", chatId: mark.chatId };
  if (mark.origin === "task" && mark.taskId) {
    return { view: "tasks", taskId: mark.taskId, ptyId: stillLive && mark.attention === "waiting" ? mark.ptyId : undefined };
  }
  if (mark.workspaceId && (mark.origin === null || mark.origin === "code")) return { view: "code", workspaceId: mark.workspaceId, ptyId: stillLive ? mark.ptyId : undefined };
  if (mark.runId) return { view: "runs", runId: mark.runId };
  return mark.workspaceId ? { view: "code", workspaceId: mark.workspaceId } : { view: "home" };
}

/** Where a notification said inside the window opens: the same place a click on the desktop one would. */
export function noteRoute(target: NoteTarget): Route | null {
  if (target.route && isRoute(target.route)) return target.route;
  if (target.taskId) return { view: "tasks", taskId: target.taskId };
  if (target.routineId) return { view: "routines", routineId: target.routineId };
  if (target.runId) return { view: "runs", runId: target.runId };
  if (target.chatId) return target.agentId ? { view: "agents", agentId: target.agentId, tab: "chats", chatId: target.chatId } : { view: "chat", chatId: target.chatId };
  if (target.workspaceId) return { view: "code", workspaceId: target.workspaceId };
  return null;
}

// ------------------------------------------------------------------ floating layers
// The browser dock is a native view that Electron draws above the whole page. Tooltips and
// toasts keep clear of the area it publishes. Menus, dialogs and the tour register the space
// they take, and while one of them lands on the dock, the dock shows a still of its page instead.
// Notifications never move the page: over one, they are drawn above it (components/OverPage.tsx).

let dockArea: Box | null = null;
/** `passive`: a bar, or Viby's panel. The page beneath it makes room and keeps running rather than stepping aside. */
const layers = new Map<symbol, { layer: Layer; passive: boolean }>();
const layerListeners = new Set<() => void>();

function layersChanged(): void {
  for (const listener of layerListeners) listener();
}

function subscribeLayers(listener: () => void): () => void {
  layerListeners.add(listener);
  return () => layerListeners.delete(listener);
}

let dockAreaOwner: "dock" | "browser" = "dock";

/** The dock or dedicated browser says where its live page is, or null while it has none on screen. */
export function setDockArea(area: Box | null, owner: "dock" | "browser" = "dock"): void {
  if (area === null && dockArea !== null && dockAreaOwner !== owner) return;
  if (area !== null) dockAreaOwner = owner;
  if (sameBox(dockArea, area)) return;
  dockArea = area;
  layersChanged();
}

/** Where the dock's page is, for floating things that keep clear of it. */
export function useDockArea(): Box | null {
  return useSyncExternalStore(subscribeLayers, () => dockArea);
}

const activeLayers = () => [...layers.values()].filter((item) => !item.passive).map((item) => item.layer);
const passiveBoxes = () => [...layers.values()].flatMap((item) => (item.passive && item.layer !== "window" ? [item.layer] : []));

/** Whether a registered layer lands on the dock right now, and the page can't simply make room for it. */
export function dockCovered(): boolean {
  if (!dockArea) return false;
  return covers(activeLayers(), dockArea) || carve(dockArea, passiveBoxes()) === null;
}

/** The part of the dock's area its live page may fill: all of it, less what a bar or Viby's panel needs. */
export function dockFit(): Box | null {
  return dockArea && (carve(dockArea, passiveBoxes()) ?? dockArea);
}

const fitKey = () => {
  const fit = dockFit();
  return fit ? `${fit.left} ${fit.top} ${fit.right} ${fit.bottom}` : "";
};

/** Changes whenever the room for the live page does. */
export function useDockFit(): string {
  return useSyncExternalStore(subscribeLayers, fitKey);
}

/** True while a registered layer lands on the dock. */
export function useDockCovered(): boolean {
  return useSyncExternalStore(subscribeLayers, dockCovered);
}

/** Whether a full-window modal overlay (dialog, sheet, switcher, tour, Viby bar) is open right now. */
export function windowOverlayCovered(): boolean {
  for (const { layer } of layers.values()) {
    if (layer === "window") return true;
  }
  return false;
}

/** True while a full-window modal overlay is open. */
export function useWindowOverlayCovered(): boolean {
  return useSyncExternalStore(subscribeLayers, windowOverlayCovered);
}

/** Register the space a floating layer takes; null while it takes none. Pass a stable value. */
export function useLayer(layer: Layer | null, passive = false): void {
  const id = useRef(Symbol("layer")).current;
  useLayoutEffect(() => {
    if (!layer) return;
    layers.set(id, { layer, passive });
    layersChanged();
    return () => {
      layers.delete(id);
      layersChanged();
    };
  }, [id, layer, passive]);
}

/** A dialog, sheet or tour: its scrim covers the whole window while it is open. */
export function useOverlay(open: boolean): void {
  useLayer(open ? "window" : null);
}

// ------------------------------------------------------------------ toasts

export type ToastKind = "info" | "success" | "error";

/** A button on a toast, like Undo. */
export interface ToastAction {
  label: string;
  run: () => void;
  /** Not an undo: Ctrl+Z leaves it alone (Continue all, say). */
  notUndo?: boolean;
}

export interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  body?: string;
  action?: ToastAction;
  /** More buttons, under the text; Ctrl+Z never runs these. */
  more?: ToastAction[];
  /** A line under the text saying what the buttons are for. */
  note?: string;
  /** Stays until closed, for a problem the person may want to report. */
  stay?: boolean;
}

/** What a toast can carry besides its one action. */
export type ToastExtra = Pick<Toast, "more" | "note" | "stay">;

interface Toaster {
  /** Shows a toast; its id, for dismiss. */
  push: (kind: ToastKind, title: string, body?: string, action?: ToastAction, extra?: ToastExtra) => number;
  dismiss: (id: number) => void;
  fail: (error: unknown, title?: string) => void;
  /**
   * Holds every toast's timer while the pointer is on the stack or the keys are in it (`why` says
   * which), so one isn't taken away while it is being read or its button reached; let go, each runs
   * out what it had left.
   */
  hold: (why: "pointer" | "focus", on: boolean) => void;
}

/** How many toasts are on screen at once. */
export const MAX_TOASTS = 5;

/** What a toast loses least: one to report that stays, then one with a button (Undo), then a problem, then any other. */
function keepRank(toast: Toast): number {
  if (toast.stay) return 3;
  if (toast.action || toast.more?.length) return 2;
  return toast.kind === "error" ? 1 : 0;
}

/**
 * The toasts with `next` added. Past `max`, the oldest of those that matter least goes first: six
 * "saved" notes in a row don't push out an Undo, a "Continue all" or a problem to report. The new
 * one always shows.
 */
export function addToast(list: readonly Toast[], next: Toast, max = MAX_TOASTS): Toast[] {
  const kept = [...list];
  while (kept.length >= max) {
    let drop = 0;
    for (let index = 1; index < kept.length; index++) if (keepRank(kept[index]) < keepRank(kept[drop])) drop = index;
    kept.splice(drop, 1);
  }
  return [...kept, next];
}

/** How long a toast stays: a problem or one with a button long enough to reach it; one to report until closed. */
export function toastTime(kind: ToastKind, action: ToastAction | undefined, extra?: ToastExtra): number | null {
  if (extra?.stay) return null;
  return kind === "error" || action ? 9000 : 4500;
}

/** At least this long left after the pointer or the keys leave the stack, so a toast doesn't vanish the moment they do. */
const AFTER_HOLD_MS = 1500;

// Two contexts: the actions never change, so the many components that raise toasts don't
// re-render when one comes or goes. Only <Toasts> reads the list.
const ToastContext = createContext<Toaster | null>(null);
const ToastListContext = createContext<Toast[]>([]);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  // Each toast's timer: what it has left, and the running timeout unless the stack is held.
  const timers = useRef(new Map<number, { left: number; since: number; handle: ReturnType<typeof setTimeout> | null }>());
  const holding = useRef(new Set<string>());
  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer?.handle) clearTimeout(timer.handle);
    timers.current.delete(id);
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);
  const run = useCallback(
    (id: number, ms: number) => {
      const timer = { left: ms, since: Date.now(), handle: null as ReturnType<typeof setTimeout> | null };
      if (!holding.current.size) timer.handle = setTimeout(() => dismiss(id), ms);
      timers.current.set(id, timer);
    },
    [dismiss],
  );
  const hold = useCallback(
    (why: string, on: boolean) => {
      const was = holding.current.size > 0;
      if (on) holding.current.add(why);
      else holding.current.delete(why);
      const now = holding.current.size > 0;
      if (was === now) return;
      for (const [id, timer] of timers.current) {
        if (now && timer.handle) {
          clearTimeout(timer.handle);
          timer.handle = null;
          timer.left -= Date.now() - timer.since;
        } else if (!now && !timer.handle) {
          timer.left = Math.max(timer.left, AFTER_HOLD_MS);
          timer.since = Date.now();
          timer.handle = setTimeout(() => dismiss(id), timer.left);
        }
      }
    },
    [dismiss],
  );
  useEffect(
    () => () => {
      for (const timer of timers.current.values()) if (timer.handle) clearTimeout(timer.handle);
    },
    [],
  );
  const push = useCallback(
    (kind: ToastKind, title: string, body?: string, action?: ToastAction, extra?: ToastExtra) => {
      seq.current += 1;
      const id = seq.current;
      setToasts((prev) => {
        const next = addToast(prev, { id, kind, title, body, action, ...extra });
        // One pushed out goes with its timer.
        for (const gone of prev) {
          if (next.includes(gone)) continue;
          const timer = timers.current.get(gone.id);
          if (timer?.handle) clearTimeout(timer.handle);
          timers.current.delete(gone.id);
        }
        return next;
      });
      const ms = toastTime(kind, action, extra);
      if (ms !== null) run(id, ms);
      return id;
    },
    [run],
  );
  // Ctrl+Z takes the newest toast's action (Undo) while it's up, unless you're typing somewhere.
  const latest = useRef<Toast | undefined>(undefined);
  latest.current = [...toasts].reverse().find((toast) => toast.action && !toast.action.notUndo);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isShortcut("toast.undo", event)) return;
      const target = event.target as HTMLElement | null;
      // A finished run's replayed screen (its xterm's own textarea included) takes no typing, so Ctrl+Z still undoes there.
      if (!target?.closest(".term.replay") && target?.closest("input, textarea, select, [contenteditable='true'], .xterm")) return;
      const toast = latest.current;
      if (!toast?.action) return;
      event.preventDefault();
      dismiss(toast.id);
      toast.action.run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dismiss]);
  const fail = useCallback((error: unknown, title = translate("common.failed")) => push("error", title, errorText(error)), [push]);
  const actions = useMemo(() => ({ push, dismiss, fail, hold }), [push, dismiss, fail, hold]);
  return (
    <ToastContext.Provider value={actions}>
      <ToastListContext.Provider value={toasts}>{children}</ToastListContext.Provider>
    </ToastContext.Provider>
  );
}

export function useToast(): Toaster {
  const toaster = useContext(ToastContext);
  if (!toaster) throw new Error("useToast outside ToastProvider");
  return toaster;
}

/** The toasts on screen, for <Toasts>: reading them re-renders on every toast. */
export function useToastList(): Toast[] {
  return useContext(ToastListContext);
}

/**
 * After a delete: a toast saying what went, with Undo (and Ctrl+Z) to put it back. Deleting
 * this way needs no "are you sure?" first.
 */
export function useDeleted(): (title: string, deleted: Deleted) => void {
  const t = useT();
  const { push, fail } = useToast();
  return useCallback(
    (title: string, deleted: Deleted) =>
      push("info", title, deleted.copyLeft ? t("core.copyUntrusted") : undefined, {
        label: t("common.undo"),
        run: () => void call("undo.delete", deleted.undo).catch((error: unknown) => fail(error, t("common.undoFailed"))),
      }),
    [push, fail, t],
  );
}

/**
 * After deleting several at once (Select in a list): one toast for them all, whose Undo (and
 * Ctrl+Z) puts every one back, the last deleted first.
 */
export function useDeletedMany(): (title: string, deleted: readonly Deleted[]) => void {
  const t = useT();
  const { push, fail } = useToast();
  return useCallback(
    (title: string, deleted: readonly Deleted[]) => {
      if (!deleted.length) return;
      push("info", title, deleted.some((one) => one.copyLeft) ? t("core.copyUntrusted") : undefined, {
        label: t("common.undo"),
        run: () =>
          void (async () => {
            let failed: unknown = null;
            // One that is too late to undo doesn't keep the others from coming back.
            for (const one of [...deleted].reverse()) {
              try {
                await call("undo.delete", one.undo);
              } catch (error) {
                failed ??= error;
              }
            }
            if (failed) fail(failed, t("common.undoFailed"));
          })(),
      });
    },
    [push, fail, t],
  );
}

/**
 * Deletes each of `items` in turn. Stops at the first that fails, and hands back the ones already
 * gone (so their Undo can still be offered) with that failure.
 */
export async function deleteEach<T>(items: readonly T[], remove: (item: T) => Promise<Deleted>): Promise<{ gone: T[]; deleted: Deleted[]; error: unknown }> {
  const gone: T[] = [];
  const deleted: Deleted[] = [];
  for (const item of items) {
    try {
      deleted.push(await remove(item));
      gone.push(item);
    } catch (error) {
      return { gone, deleted, error };
    }
  }
  return { gone, deleted, error: null };
}

/** Run an async action, report failure as a toast, and track whether it is running. */
export function useAction<A extends unknown[], R>(
  action: (...args: A) => Promise<R>,
  failTitle?: string,
): [(...args: A) => Promise<R | undefined>, boolean] {
  const { fail } = useToast();
  const [busy, setBusy] = useState(false);
  const ref = useRef(action);
  ref.current = action;
  const run = useCallback(
    async (...args: A) => {
      setBusy(true);
      try {
        return await ref.current(...args);
      } catch (error) {
        fail(error, failTitle);
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [fail, failTitle],
  );
  return [run, busy];
}

// ------------------------------------------------------------------ confirm

export interface ConfirmRequest {
  title: string;
  body?: ReactNode;
  confirm?: string;
  danger?: boolean;
}

type PendingConfirm = ConfirmRequest & { resolve: (ok: boolean) => void };

interface Confirmer {
  request: PendingConfirm | null;
  ask: (request: ConfirmRequest) => Promise<boolean>;
  settle: (ok: boolean) => void;
}

/**
 * One question on screen at a time. A second one takes its place and answers the first with
 * "no", so whoever asked it isn't left waiting on a dialog that is gone.
 */
export function confirmSlot(show: (request: PendingConfirm | null) => void): Pick<Confirmer, "ask" | "settle"> {
  let pending: PendingConfirm | null = null;
  return {
    ask: (next) =>
      new Promise<boolean>((resolve) => {
        const replaced = pending;
        pending = { ...next, resolve };
        show(pending);
        replaced?.resolve(false);
      }),
    settle: (ok) => {
      const answered = pending;
      pending = null;
      show(null);
      answered?.resolve(ok);
    },
  };
}

const ConfirmContext = createContext<Confirmer | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Confirmer["request"]>(null);
  const [{ ask, settle }] = useState(() => confirmSlot(setRequest));
  const value = useMemo(() => ({ request, ask, settle }), [request, ask, settle]);
  return <ConfirmContext.Provider value={value}>{children}</ConfirmContext.Provider>;
}

export function useConfirm(): (request: ConfirmRequest) => Promise<boolean> {
  const confirmer = useContext(ConfirmContext);
  if (!confirmer) throw new Error("useConfirm outside ConfirmProvider");
  return confirmer.ask;
}

export function useConfirmState(): Confirmer {
  const confirmer = useContext(ConfirmContext);
  if (!confirmer) throw new Error("useConfirmState outside ConfirmProvider");
  return confirmer;
}
