import { ArrowUp, Mic, Square, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { DEFAULT_DICTATE_KEYS, DICTATE_BUTTONS, dictateKeysLabel, vocabularyPrompt } from "../shared/dictation.js";
import { typedIn } from "../shared/terminal-input.js";
import type { Dictation, VoiceState } from "../shared/api.js";
import { MAX_SECONDS } from "../shared/voice-catalog.js";
import { call, on, useAgents, useEngines, useQuery, useRoutines, useSettings } from "./api.js";
import { Button } from "./components/ui.js";
import { barSpot, boxOf, type Box } from "./floating.js";
import { t as translate, useT, type Key, type Vars } from "./i18n/index.js";
import { Rich } from "./i18n/Rich.js";
import { useDockArea, useLayer, useNav, useToast } from "./state.js";
import { usePrivacy } from "./privacy.js";
import { micRelease } from "./mic.js";
import { cue } from "./sounds.js";
import { isShortcut, setDictateKeys } from "./shortcuts.js";

// Hold Ctrl+Shift+Space (or the keys picked in Settings → Voice), or hold the mic, and let go: the
// words land in the box or terminal that has focus and wait there. A quick click on the mic keeps
// it listening instead, until the mic (or Stop) is clicked again, for dictating without holding
// anything down. A mouse button picked in Settings works like the mic. With words waiting in a
// terminal, a Send button can stand in for Enter. Esc drops the recording. Super+Alt+V (vibeforge --voice start/stop)
// does the same for one agent — the one chosen in Settings, or the one you last dictated to —
// and leaves the words in that agent's chat. Spoken voice belongs only to Viby (call.tsx).

/** The dictate keys as keycaps, as Settings has them now: "Ctrl+Shift+Space". */
export function useDictateKeys(): string {
  return dictateKeysLabel(useSettings().data?.voice.keys ?? DEFAULT_DICTATE_KEYS);
}

/** The mouse button (`MouseEvent.button`) that dictates, so the window's back and forward leave it alone. */
let dictateButton: number | null = null;

export function mouseDictateButton(): number | null {
  return dictateButton;
}

/** While Settings listens for new dictate keys, pressing the old ones doesn't dictate. */
let capturingKeys = false;

export function setKeyCapture(on: boolean): void {
  capturingKeys = on;
}

export interface DictationTarget {
  /** Shown while listening: where the words will go. */
  label: string;
  /** The box or pane; a target that is no longer on screen is skipped. */
  element: () => HTMLElement | null;
  /** Put the words in for review. Dictation never sends them. */
  insert: (text: string) => void;
  /** The box sends on its own Enter and says so. A terminal's next Enter is the send. */
  ownsSend?: boolean;
  /** The agent this box belongs to, so the desktop key can come back to them. */
  agentId?: () => string | null;
  /** The terminal the words reach, once there is one, for the Send button. */
  ptyId?: () => string | null;
  /** Names this target expects to hear, such as the files in its workspace. */
  words?: () => string[] | Promise<string[]>;
  /** A field on a web page, which is outside this window: the keys stay there. */
  onPage?: true;
}

// ------------------------------------------------------------------ targets

let lastTarget: DictationTarget | null = null;
/** The agent a dictation last landed on. The desktop key uses this when Settings names nobody. */
let lastSpoken: string | null = null;

function onScreen(target: DictationTarget | null): target is DictationTarget {
  const element = target?.element();
  return Boolean(element && element.isConnected && element.getClientRects().length > 0);
}

export function setDictationTarget(target: DictationTarget): void {
  lastTarget = target;
}

/**
 * Makes a box or pane a place dictation can land: it becomes the target when anything inside it
 * takes focus. Returns the handler to put on its outer element, and the target itself.
 */
export function useDictationTarget(make: () => DictationTarget): { onFocusCapture: () => void; target: DictationTarget } {
  const makeRef = useRef(make);
  makeRef.current = make;
  // One stable object whose members always reach the latest closures.
  const target = useRef<DictationTarget>({
    get label() {
      return makeRef.current().label;
    },
    element: () => makeRef.current().element(),
    insert: (text) => makeRef.current().insert(text),
    get ownsSend() {
      return Boolean(makeRef.current().ownsSend);
    },
    agentId: () => makeRef.current().agentId?.() ?? null,
    ptyId: () => makeRef.current().ptyId?.() ?? null,
    words: () => makeRef.current().words?.() ?? [],
  }).current;
  useEffect(
    () => () => {
      if (lastTarget === target) lastTarget = null;
    },
    [target],
  );
  return { onFocusCapture: () => setDictationTarget(target), target };
}

// ------------------------------------------------------------------ drafts
// Words for an agent's chat that isn't on screen yet (the desktop key): its composer takes them
// when it appears.

const drafts = new Map<string, string>();
const draftListeners = new Set<() => void>();

export function setDraft(chatId: string, text: string): void {
  drafts.set(chatId, text);
  for (const notify of draftListeners) notify();
}

/** Calls `take` with any words waiting for `chatId`, now and whenever some arrive. */
export function useDraft(chatId: string | null | undefined, take: (text: string) => void): void {
  const takeRef = useRef(take);
  takeRef.current = take;
  useEffect(() => {
    if (!chatId) return;
    const check = () => {
      const text = drafts.get(chatId);
      if (text === undefined) return;
      drafts.delete(chatId);
      takeRef.current(text);
    };
    check();
    draftListeners.add(check);
    return () => {
      draftListeners.delete(check);
    };
  }, [chatId]);
}

// ------------------------------------------------------------------ a terminal's Enter
// Pasting into a terminal does not send. When the person sends or clears by hand, dismiss the Send button.

/** What a terminal just sent to its program: clears the Send button once sent or cancelled by hand. */
export function notePtyInput(ptyId: string, data: string): void {
  // Only what was typed counts: a terminal also reports focus (Claude Code asks for it, and
  // pressing Send moves focus), the mouse and arrow keys as escape sequences.
  const typed = typedIn(data);
  // Ctrl+U clears the line, Ctrl+C and Esc give up on it.
  const gaveUp = data === "\x1b" || /[\x03\x15]/.test(typed);
  const sent = /[\r\n]/.test(typed);
  // Sent, cleared or given up on by hand: the Send button has nothing left to send.
  if (waiting && waiting.ptyId === ptyId && (gaveUp || sent)) setWaiting(null);
}

// ------------------------------------------------------------------ state from the main process

let state: VoiceState = { phase: "idle", level: 0, seconds: 0, speech: null };
let currentLevel = 0;
const stateListeners = new Set<() => void>();
const levelListeners = new Set<() => void>();
let wired = false;

function sameVoiceWithoutLevel(a: VoiceState, b: VoiceState): boolean {
  return a.phase === b.phase && Math.floor(a.seconds) === Math.floor(b.seconds) && a.speech === b.speech;
}

function wire(): void {
  if (wired || typeof window === "undefined" || !window.vibeforge) return;
  wired = true;
  on("voice", (next) => {
    const normalized = next.level === 0 ? next : { ...next, level: 0 };
    const stateChanged = !sameVoiceWithoutLevel(state, normalized);
    const levelChanged = next.level !== currentLevel;
    currentLevel = next.level;
    if (stateChanged) state = normalized;
    if (stateChanged) for (const notify of stateListeners) notify();
    if (levelChanged) for (const notify of levelListeners) notify();
  });
}

function subscribe(set: Set<() => void>) {
  return (listener: () => void) => {
    wire();
    set.add(listener);
    return () => set.delete(listener);
  };
}

const subscribeState = subscribe(stateListeners);
const subscribeLevel = subscribe(levelListeners);

export function useVoiceState(): VoiceState {
  return useSyncExternalStore(subscribeState, () => state, () => state);
}

/** High-frequency 16Hz mic level isolated from useVoiceState() so non-meter UI does not re-render each tick. */
export function useVoiceLevel(): number {
  return useSyncExternalStore(subscribeLevel, () => currentLevel, () => currentLevel);
}

export const useVoiceStatus = () => useQuery("voice", ["voice", "settings", "engines"], () => call("voice.status"));

// ------------------------------------------------------------------ the session

interface Session {
  target: DictationTarget;
  /** The focused box, or one agent's chat (the desktop key). */
  place: "focus" | "agent";
  /** Recording has stopped and whisper is working on it. */
  finishing: boolean;
  /** Started with a click on the mic, so it listens until clicked again rather than until let go. */
  latched?: boolean;
  /** What started it: the keys, the on-screen mic, or the mouse button. */
  via: "keys" | "mic" | "mouse";
}

let session: Session | null = null;
/** Bumped when a recording is dropped, so a finish already in flight inserts nothing. */
let generation = 0;
let starting: Promise<unknown> = Promise.resolve();
const sessionListeners = new Set<() => void>();

function notifySession(): void {
  for (const notify of sessionListeners) notify();
}

function setSession(next: Session | null): void {
  session = next;
  notifySession();
}

const subscribeSession = (listener: () => void) => {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
};

function useSession(): Session | null {
  return useSyncExternalStore(subscribeSession, () => session, () => session);
}

// ------------------------------------------------------------------ words waiting for Enter
// After dictating into a terminal, a Send button can press its Enter, for whoever is leaning back
// with only the mouse. Gone once the words are sent, cleared, dictated over, or the terminal goes.

interface Waiting {
  target: DictationTarget;
  ptyId: string;
}

let waiting: Waiting | null = null;
const waitingListeners = new Set<() => void>();

function setWaiting(next: Waiting | null): void {
  if (waiting === next) return;
  waiting = next;
  for (const notify of waitingListeners) notify();
}

const subscribeWaiting = (listener: () => void) => {
  waitingListeners.add(listener);
  return () => waitingListeners.delete(listener);
};

function useWaiting(): Waiting | null {
  return useSyncExternalStore(subscribeWaiting, () => waiting, () => waiting);
}

/** Press Enter in the terminal the words are waiting in, as if typed there. */
function sendWaiting(): void {
  const ready = waiting;
  if (!ready) return;
  setWaiting(null);
  notePtyInput(ready.ptyId, "\r");
  void call("pty.write", ready.ptyId, "\r").catch(() => undefined);
  // Back to the terminal, for typing more after the answer.
  ready.target.element()?.querySelector<HTMLElement>(".xterm-helper-textarea")?.focus();
}

interface Controller {
  /** The on-screen mic. */
  begin: (target: DictationTarget) => void;
  /** The recording just begun keeps going until it is stopped. */
  latch: () => void;
  finish: () => void;
  cancel: () => void;
}

let controller: Controller | null = null;

// ------------------------------------------------------------------ small helpers

/** The keys are in a web page inside the window: the window itself says it has no focus, yet the person is looking at it. */
let onPage = false;

function focused(): boolean {
  return onPage || document.hasFocus();
}

const EMPTY_KEYS: Record<"short" | "silent" | "nothing", Key> = {
  short: "voice.empty.short",
  silent: "voice.empty.silent",
  nothing: "voice.empty.nothing",
};

const say = (key: Key, vars?: Vars) => translate(key, vars);

/** What the main process says when Cancel, a lock or the page going ended a transcription (electron/voice.ts). */
const CANCELLED = "Dictation cancelled.";

// ------------------------------------------------------------------ the layer

/**
 * Owns the shortcut, talks to the main process, and draws the listening bar. Mounted once, in
 * the shell.
 */
export function VoiceLayer() {
  const { push, fail, dismiss } = useToast();
  const { go } = useNav();
  const status = useVoiceStatus();
  const settings = useSettings().data;
  const agents = useAgents().data;
  const engines = useEngines().data;
  const routines = useRoutines().data;
  const current = useSession();
  const busy = useRef(false);

  const { active: privacyOn } = usePrivacy();
  const refs = useRef({ status: status.data, settings, agents, engines, routines, privacyOn });
  refs.current = { status: status.data, settings, agents, engines, routines, privacyOn };

  /** A toast in the window, or a desktop notification while it is in the background. */
  const inform = useCallback(
    (kind: "info" | "success" | "error", title: string, body?: string) => {
      if (focused()) push(kind, title, body);
      // Through the main process, so it has the icon every other notification has.
      else void call("app.notify", { title, body: body ?? "", always: true, silent: true });
    },
    [push],
  );

  /** Words that went into a terminal wait for its Enter: offer a Send button for it, if Settings wants one. */
  const offerSend = (target: DictationTarget, via: Session["via"]) => {
    const when = refs.current.settings?.voice.sendButton ?? "pointer";
    if (when === "off" || (when === "pointer" && via === "keys")) return;
    // A message box has its own Send next to the mic.
    if (target.ownsSend) return;
    const ptyId = target.ptyId?.() ?? null;
    if (ptyId) setWaiting({ target, ptyId });
  };

  const ensureReady = useCallback((): boolean => {
    if (refs.current.status && !refs.current.status.ready) {
      inform("info", say("voice.notReady"), say("voice.notReadyBody"));
      if (focused()) {
        go({ view: "settings", section: "voice" });
      }
      return false;
    }
    return true;
  }, [go, inform]);

  const listen = useCallback(
    (into: DictationTarget, place: Session["place"], via: Session["via"]) => {
      const gen = generation;
      busy.current = true;
      setSession({ target: into, place, finishing: false, via });
      cue("voiceStart");
      starting = call("voice.start").then(
        () => {
          busy.current = false;
          // Dropped while the microphone was still opening.
          if (generation !== gen) void call("voice.cancel").catch(() => undefined);
        },
        (error: unknown) => {
          busy.current = false;
          if (generation === gen) {
            generation += 1;
            setSession(null);
            if (focused()) fail(error, say("voice.failed"));
            else inform("error", say("voice.failed"), error instanceof Error ? error.message : String(error));
          }
          throw error;
        },
      );
    },
    [fail, inform],
  );

  /** The desktop key's agent: the one in Settings, or the one last dictated to. */
  const resolveAgent = useCallback((): { id: string; name: string } | null => {
    const list = refs.current.agents;
    const chosen = refs.current.settings?.voice.agent ?? "";
    // While the agent list is still loading, a saved id is trusted; once it has loaded, a deleted agent is skipped.
    const known = (agentId: string) => !list || list.some((agent) => agent.id === agentId);
    const id = (chosen && known(chosen) ? chosen : null) ?? (lastSpoken && known(lastSpoken) ? lastSpoken : null);
    if (!id) return null;
    const agent = list?.find((item) => item.id === id);
    return { id, name: agent?.name ?? id };
  }, []);

  /** Leave the words in the agent's latest chat, without sending them. */
  const deliver = useCallback(
    async (agentId: string, name: string, text: string) => {
      const chats = await call("chats.list", { agentId });
      const chat =
        chats.find((item) => item.live) ??
        [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ??
        (await call("chats.create", { agentId }));
      lastSpoken = agentId;
      setDraft(chat.id, text);
      go({ view: "agents", agentId, tab: "chats", chatId: chat.id });
      const wasFocused = focused();
      void call("app.focus").catch(() => undefined);
      if (!wasFocused) inform("info", say("voice.toAgentReview", { name }), text);
    },
    [go, inform],
  );

  const begin = useCallback(
    (into: DictationTarget, place: Session["place"], via: Session["via"]) => {
      if (session || busy.current) return;
      setWaiting(null);
      // Starting dictation silences any speech currently playing.
      void call("voice.silence").catch(() => undefined);
      listen(into, place, via);
    },
    [listen],
  );

  /** Whether it began: false when dictation isn't set up or nothing has focus. */
  const beginFocused = useCallback((via: Session["via"]): boolean => {
    if (session || busy.current) return false;
    if (!ensureReady()) return false;
    const into = onScreen(lastTarget) ? lastTarget : null;
    if (!into) {
      inform("info", say("voice.noTarget"), say("voice.noTargetBody"));
      return false;
    }
    begin(into, "focus", via);
    return true;
  }, [begin, ensureReady, inform]);

  /** Dictation started on a web page: into its field, or, with none in use, wherever the words last went. */
  const beginOnPage = useCallback(
    (via: Session["via"], site: string | null): boolean => {
      if (!site) return beginFocused(via);
      if (session || busy.current || !ensureReady()) return false;
      begin(
        {
          label: refs.current.privacyOn ? say("voice.webPage") : site,
          // The page is a view of its own over the window; whether it still takes the words is asked when they come.
          element: () => document.body,
          onPage: true,
          insert: (text) => {
            void call("browser.dictate", text)
              .catch(() => false)
              .then(async (done) => {
                if (done || !text) return;
                await call("app.copyText", text);
                inform("info", say("voice.targetGone"), text);
              });
          },
        },
        "focus",
        via,
      );
      return true;
    },
    [begin, beginFocused, ensureReady, inform],
  );

  const beginAgent = useCallback(() => {
    if (session || busy.current) return;
    if (!ensureReady()) return;
    const agent = resolveAgent();
    if (!agent) {
      inform("info", say("voice.noAgent"), say("voice.noAgentBody"));
      if (focused()) {
        go({ view: "settings", section: "voice" });
      }
      return;
    }
    begin(
      {
        label: agent.name,
        // Always "on screen": the words are delivered to the chat, not to whatever has focus.
        element: () => document.body,
        agentId: () => agent.id,
        insert: (text) => {
          void deliver(agent.id, agent.name, text).catch((error: unknown) => fail(error, say("voice.failed")));
        },
      },
      "agent",
      "keys",
    );
  }, [begin, deliver, ensureReady, fail, go, inform, resolveAgent]);

  /** The toast offering Try again for a kept dictation: one at a time, the latest. */
  const retryToast = useRef<number | null>(null);

  /**
   * Hear a kept dictation again (Try again). Its words go where the first try's would have, or
   * onto the clipboard when part of them is already there (`copy`).
   */
  const again = useCallback((retryId: string, ending: Session, copy: boolean) => {
    if (session || busy.current) {
      inform("info", say("voice.retryBusy"));
      return;
    }
    if (retryToast.current !== null) dismiss(retryToast.current);
    retryToast.current = null;
    const gen = generation;
    setSession({ ...ending, finishing: true, latched: false });
    void (async () => {
      try {
        const result = await call("voice.retry", retryId);
        if (generation !== gen) return;
        setSession(null);
        await landRef.current(result, ending, copy);
      } catch (error) {
        if (generation !== gen) return;
        setSession(null);
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes(CANCELLED)) return;
        if (focused()) fail(error, say("voice.failed"));
        else inform("error", say("voice.failed"), message);
      } finally {
        if (generation === gen) setSession(null);
      }
    })();
  }, [dismiss, fail, inform]);

  /** What a dictation heard, put where it belongs, with a word on anything that went wrong. */
  const land = useCallback(
    async (result: Dictation, ending: Session, copy = false) => {
      // None of it could be heard: the audio is kept, and Try again hears it once more.
      if (result.failed) {
        cue("voiceCancel");
        const body = result.micStopped ? `${say("voice.micStopped")}: ${result.micStopped}. ${result.failed}` : result.failed;
        if (!focused() || !result.retryId) {
          inform("error", say("voice.failed"), body);
          return;
        }
        const retryId = result.retryId;
        retryToast.current = push("error", say("voice.failed"), body, undefined, {
          more: [{ label: say("common.tryAgain"), run: () => again(retryId, ending, false), notUndo: true }],
          note: say("voice.keptNote"),
          stay: true,
        });
        return;
      }
      if (result.empty) {
        if (ending.target.onPage) ending.target.insert("");
        cue("voiceCancel");
        inform("info", result.micStopped ? `${say("voice.micStopped")}: ${result.micStopped}` : say(EMPTY_KEYS[result.empty]));
        return;
      }
      // Heard again after part of it was already put in: the whole of it goes on the clipboard.
      if (copy) {
        await call("app.copyText", result.text);
        inform("info", say("voice.copiedWhole"), result.text);
        return;
      }
      // The box can be replaced while whisper works. With nothing left to put the words in,
      // keep them on the clipboard. The desktop key always has its agent.
      let target = ending.target;
      if (ending.place === "focus" && !onScreen(target)) {
        if (!onScreen(lastTarget)) {
          await call("app.copyText", result.text);
          inform("info", say("voice.targetGone"), result.text);
          return;
        }
        target = lastTarget;
      }
      target.insert(result.text);
      // Started on a page, for a box in the window: the keys come along, so Enter lands there.
      if (onPage && !target.onPage) void call("browser.focusWindow").catch(() => undefined);
      if (ending.place === "focus") {
        const agentId = target.agentId?.() ?? null;
        if (agentId) lastSpoken = agentId;
        offerSend(target, ending.via);
      }
      if (result.gaps && result.retryId) {
        // Part of it couldn't be heard: what was heard is in, marked where it wasn't.
        const retryId = result.retryId;
        const title = translate.count("voice.gaps", result.gaps);
        if (focused())
          retryToast.current = push("info", title, say("voice.gapsBody"), undefined, {
            more: [{ label: say("common.tryAgain"), run: () => again(retryId, ending, true), notUndo: true }],
            note: say("voice.keptNote"),
            stay: true,
          });
        else inform("info", title, say("voice.gapsBody"));
      }
      // It stopped by itself, at the limit or because the microphone went: say so, or the talking
      // after it seems lost.
      if (result.micStopped) inform("info", say("voice.micStopped"), `${result.micStopped}. ${say("voice.micStoppedBody")}`);
      else if (result.full) inform("info", say("voice.full", { minutes: MAX_SECONDS / 60 }), say("voice.fullBody"));
      else if (!result.gaps && ending.place === "focus" && !focused()) inform("info", say("voice.pastedInto", { target: target.label }), result.text);
    },
    [again, inform, push],
  );
  const landRef = useRef(land);
  landRef.current = land;

  const finish = useCallback(() => {
    const ending = session;
    if (!ending || ending.finishing) return;
    const gen = generation;
    setSession({ ...ending, finishing: true });
    cue("voiceStop");
    void (async () => {
      try {
        await starting;
      } catch {
        return;
      }
      if (generation !== gen) return;
      const { agents: agentList, engines: engineList, routines: routineList } = refs.current;
      let targetWords: string[] = [];
      try {
        targetWords = await (ending.target.words?.() ?? []);
      } catch {
        /* the prompt is only a hint */
      }
      const prompt = vocabularyPrompt([
        "VibeForge",
        ...(agentList ?? []).map((agent) => agent.name),
        ...(routineList ?? []).map((routine) => routine.name),
        ...(engineList ?? []).map((engine) => engine.label),
        ...targetWords,
      ]);
      try {
        const result = await call("voice.stop", prompt);
        if (generation !== gen) return;
        setSession(null);
        await land(result, ending);
      } catch (error) {
        if (generation !== gen) return;
        setSession(null);
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("Nothing is being recorded") || message.includes(CANCELLED)) return;
        if (focused()) fail(error, say("voice.failed"));
        else inform("error", say("voice.failed"), message);
      } finally {
        if (generation === gen) setSession(null);
      }
    })();
  }, [land, fail, inform]);

  // Esc, the Cancel button or the desktop key: drops a recording, or stops turning one into text.
  const cancel = useCallback(() => {
    if (!session) return;
    generation += 1;
    if (session.target.onPage) session.target.insert("");
    setSession(null);
    cue("voiceCancel");
    void call("voice.cancel").catch(() => undefined);
  }, []);

  useEffect(() => {
    controller = {
      begin: (target) => {
        if (!ensureReady()) return;
        begin(target, "focus", "mic");
      },
      latch: () => {
        if (session && !session.finishing && !session.latched) setSession({ ...session, latched: true });
      },
      finish,
      cancel,
    };
    return () => {
      controller = null;
    };
  }, [begin, finish, cancel, ensureReady]);

  // A keybinding outside the window: `vibeforge --voice start|stop|cancel`.
  useEffect(
    () =>
      on("voice-command", ({ action }) => {
        if (action === "start") beginAgent();
        else if (action === "stop") finish();
        else cancel();
      }),
    [beginAgent, finish, cancel],
  );

  // Hold to talk, Esc to drop it. Caught before terminals see the keys.
  // X11 autorepeat delivers a Space keyup and keydown about every 50 ms while the key is held.
  // Treating that keyup as "let go" was restarting the microphone and throwing each fragment
  // away as too short. A keyup only counts once Space stays up past the repeat gap.
  /** A hold begun on a web page, handed to the window with the keyboard; and when the key last came up here. */
  const holdFromPage = useRef<(at: number, start: () => boolean) => void>(() => undefined);
  useEffect(() => {
    let holding = false;
    let releaseTimer = 0;
    let lastUp = 0;
    holdFromPage.current = (at, start) => {
      // Let go again before the page had even answered where the words go: nothing was said.
      if (lastUp >= at || holding || session) return;
      holding = start();
    };
    const clearRelease = () => {
      if (!releaseTimer) return;
      window.clearTimeout(releaseTimer);
      releaseTimer = 0;
    };
    const isDictate = (event: KeyboardEvent) => !capturingKeys && isShortcut("voice.dictate", event);
    const down = (event: KeyboardEvent) => {
      if (capturingKeys) return;
      if (isShortcut("voice.cancel", event) && session) {
        event.preventDefault();
        event.stopPropagation();
        holding = false;
        clearRelease();
        cancel();
        return;
      }
      // While the key is held, its repeats are the hold's, whichever modifiers are still down: Ctrl
      // let go first must not send Ctrl+C (or whatever is left) to the terminal over and over.
      if ((holding || releaseTimer) && event.code === (refs.current.settings?.voice.keys.code ?? DEFAULT_DICTATE_KEYS.code)) {
        event.preventDefault();
        event.stopPropagation();
        if (releaseTimer) {
          clearRelease();
          holding = true;
        }
        return;
      }
      if (!isDictate(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (releaseTimer) {
        clearRelease();
        holding = true;
        return;
      }
      if (event.repeat || session) return;
      holding = beginFocused("keys");
    };
    const up = (event: KeyboardEvent) => {
      // A modifier coming up is not the end of the hold. Only the key itself (Space) is.
      if (event.code === (refs.current.settings?.voice.keys.code ?? DEFAULT_DICTATE_KEYS.code)) lastUp = Date.now();
      if (!holding || event.code !== (refs.current.settings?.voice.keys.code ?? DEFAULT_DICTATE_KEYS.code)) return;
      event.preventDefault();
      event.stopPropagation();
      holding = false;
      clearRelease();
      releaseTimer = window.setTimeout(() => {
        releaseTimer = 0;
        finish();
      }, 80);
    };
    // Alt-tab while the key is down must not leave the microphone open. A recording started by
    // clicking the mic (latched) isn't held by a key, so it keeps going while the pointer visits the
    // browser dock or another window; its Stop ends it.
    const blur = () => {
      clearRelease();
      if (!session || session.finishing || session.place === "agent" || session.latched) return;
      holding = false;
      finish();
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    return () => {
      clearRelease();
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", blur);
    };
  }, [beginFocused, finish, cancel]);

  // The keys and the mouse button Settings picked.
  const keys = settings?.voice.keys;
  const button = settings?.voice.mouseButton ?? "off";
  useEffect(() => {
    if (keys) setDictateKeys(keys);
  }, [keys]);
  useEffect(() => {
    dictateButton = button === "off" ? null : DICTATE_BUTTONS[button];
    return () => {
      dictateButton = null;
    };
  }, [button]);

  // The mouse button works like the mic: hold it and let go, or click it to start and click again
  // to finish. Taken before the window's back and forward, terminals and middle-click paste see it.
  const press = useRef<{ at: number; started: boolean } | null>(null);
  const pressDown = useCallback((at: number, start: () => boolean) => {
    if (session?.via === "mouse" && !session.finishing) {
      // The press that ends a latched recording, on release.
      press.current = { at, started: false };
      return;
    }
    if (session) return;
    press.current = start() ? { at, started: true } : null;
  }, []);
  const pressUp = useCallback(
    (at: number) => {
      const held = press.current;
      press.current = null;
      if (!held || session?.via !== "mouse") return;
      if (micRelease(held, at) === "latch") controller?.latch();
      else finish();
    },
    [finish],
  );
  useEffect(() => {
    if (button === "off") return;
    const which = DICTATE_BUTTONS[button];
    const take = (event: MouseEvent) => {
      if (event.button !== which) return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    };
    const down = (event: MouseEvent) => {
      if (!take(event)) return;
      // Over a box that says so, the words are for that box, as if it had been clicked first.
      if (!session && event.target instanceof Element) event.target.closest<HTMLElement>("[data-dictate]")?.focus();
      pressDown(Date.now(), () => beginFocused("mouse"));
    };
    const up = (event: MouseEvent) => {
      if (!take(event)) return;
      pressUp(Date.now());
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("mouseup", up, true);
    window.addEventListener("auxclick", take, true);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("mouseup", up, true);
      window.removeEventListener("auxclick", take, true);
    };
  }, [button, beginFocused, pressDown, pressUp]);

  // The same keys and button over a web page, which is a process of its own and passes them on.
  useEffect(() => {
    const back = () => {
      onPage = false;
    };
    window.addEventListener("focus", back);
    const off = on("page-dictate", ({ via, type, field, at }) => {
      onPage = !document.hasFocus();
      if (type === "cancel") cancel();
      else if (via === "mouse") {
        if (type === "down") pressDown(at, () => beginOnPage("mouse", field));
        else pressUp(at);
      } else holdFromPage.current(at, () => beginOnPage("keys", field));
    });
    return () => {
      window.removeEventListener("focus", back);
      off();
    };
  }, [beginOnPage, cancel, pressDown, pressUp]);

  if (current) {
    return <ListeningBar label={current.target.label} finishing={current.finishing} latched={Boolean(current.latched)} onStop={finish} onCancel={cancel} />;
  }
  return <SendBar />;
}

// ------------------------------------------------------------------ the bars

const METER_CELLS = 14;

/** Registers the bar as a floating layer, so a live page under it makes room and stays in view. */
export function useBarLayer(ref: React.RefObject<HTMLDivElement | null>, active = true, layoutKey?: string | number): void {
  const [box, setBox] = useState<Box | null>(null);
  useLayoutEffect(() => {
    void layoutKey;
    const node = ref.current;
    // Not drawn (the Send bar with nothing waiting): nothing for the dock to step aside for.
    if (!active || !node) {
      setBox(null);
      return;
    }
    const measure = () => {
      const current = ref.current;
      if (!current) {
        setBox(null);
        return;
      }
      const next = boxOf(current.getBoundingClientRect());
      setBox((prev) => (prev && prev.left === next.left && prev.top === next.top && prev.right === next.right && prev.bottom === next.bottom ? prev : next));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [ref, active, layoutKey]);
  useLayer(box, true);
}

function VoiceMeterCells() {
  const level = useVoiceLevel();
  const lit = Math.round(level * METER_CELLS);
  return (
    <span className="meter" aria-hidden>
      {Array.from({ length: METER_CELLS }, (_, i) => (
        <i key={i} className={i < lit ? (i >= METER_CELLS - 3 ? "hot" : "on") : undefined} />
      ))}
    </span>
  );
}

function ListeningBar({
  label,
  finishing,
  latched,
  onStop,
  onCancel,
}: {
  label: string;
  finishing: boolean;
  latched: boolean;
  onStop: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const voice = useVoiceState();
  const ref = useRef<HTMLDivElement>(null);
  // You often dictate about the page you are looking at: the bar keeps off a live one where it can.
  const page = useDockArea();
  const [spot, setSpot] = useState<{ centre: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => {
      const next = barSpot({ width: node.offsetWidth, height: node.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, page);
      setSpot((prev) => (prev?.centre === next?.centre && prev?.top === next?.top ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [page]);
  useBarLayer(ref, true, spot ? `${spot.centre},${spot.top}` : "");
  const transcribing = finishing || voice.phase === "transcribing";
  const seconds = Math.floor(voice.seconds);
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <div
      ref={ref}
      className={`listening${transcribing ? " transcribing" : ""}`}
      role="status"
      aria-live="polite"
      style={spot ? { left: spot.centre, top: spot.top, bottom: "auto" } : undefined}
    >
      {transcribing ? <span className="spinner" /> : <VoiceMeterCells />}
      <span className="listening-text">
        <strong>{transcribing ? t("voice.transcribing") : t("voice.listening")}</strong>
        {label && <span className="faint truncate">→ {label}</span>}
      </span>
      <span className="listening-clock mono">{clock}</span>
      {!transcribing && (
        <span className="listening-keys faint">
          <Rich text={t(latched ? "voice.clickToStop" : "voice.releaseToStop")} />
        </span>
      )}
      {!transcribing && (
        <Button size="sm" variant="primary" icon={Square} onClick={onStop}>
          {t("voice.stop")}
        </Button>
      )}
      {/* While it is turned into text too: a long dictation takes a while, and may be the wrong one. */}
      <Button size="sm" variant="ghost" onClick={onCancel} tip={t(transcribing ? "voice.cancelTranscribingTip" : "voice.cancelTip")}>
        {t("common.cancel")}
      </Button>
    </div>
  );
}

const keepFocus = (event: React.MouseEvent) => event.preventDefault();

/**
 * Send, for words waiting in a terminal: low on the terminal's right, where the line being written
 * usually leaves room. Enter in the terminal does the same.
 */
function SendBar() {
  const t = useT();
  const ready = useWaiting();
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ right: number; bottom: number } | null>(null);
  useBarLayer(ref, Boolean(ready && place), place ? `${place.right},${place.bottom}` : "");
  useEffect(() => {
    if (!ready) {
      setPlace(null);
      return;
    }
    const measure = () => {
      const element = ready.target.element();
      if (!element || !element.isConnected || !element.getClientRects().length) {
        setWaiting(null);
        return;
      }
      const rect = element.getBoundingClientRect();
      const right = Math.max(12, Math.round(window.innerWidth - rect.right + 14));
      const bottom = Math.max(12, Math.round(window.innerHeight - rect.bottom + 14));
      setPlace((prev) => (prev && prev.right === right && prev.bottom === bottom ? prev : { right, bottom }));
    };
    measure();
    // Panes move and resize: follow them via ResizeObserver + window resize without 500ms polling.
    const element = ready.target.element();
    const observer = typeof ResizeObserver !== "undefined" && element ? new ResizeObserver(measure) : null;
    if (observer && element) {
      observer.observe(element);
      if (element.parentElement) observer.observe(element.parentElement);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [ready]);
  if (!ready || !place) return null;
  return (
    <div ref={ref} className="listening send-bar" role="status" aria-live="polite" style={{ right: place.right, bottom: place.bottom }}>
      <span className="listening-text">
        <strong>{t("voice.sendReady")}</strong>
      </span>
      {/* A press here leaves focus in the terminal, so it doesn't report a blur or lose its cursor. */}
      <Button variant="primary" icon={ArrowUp} onMouseDown={keepFocus} onClick={sendWaiting} tip={t("voice.sendTip")}>
        {t("common.send")}
      </Button>
      <Button size="sm" variant="ghost" icon={X} onMouseDown={keepFocus} onClick={() => setWaiting(null)} tip={t("voice.sendDismiss")} />
    </div>
  );
}

// ------------------------------------------------------------------ the mic button

/**
 * A mic for dictating into `target`. Click it to start and click again to stop, or hold it and
 * let go; the keys (Ctrl+Shift+Space) are held the same way, and a mouse button picked in Settings
 * works like the mic.
 */
export function MicButton({ target, disabled, size, hint }: { target: DictationTarget; disabled?: boolean; size?: "sm"; hint?: string }) {
  const t = useT();
  const keys = useDictateKeys();
  const current = useSession();
  const ready = useVoiceStatus().data?.ready ?? false;
  const mine = current?.target === target;
  const transcribing = mine && current.finishing;
  const press = useRef<{ at: number; started: boolean } | null>(null);
  const toggle = () => {
    if (mine) controller?.finish();
    else {
      controller?.begin(target);
      controller?.latch();
    }
  };
  return (
    <Button
      variant="ghost"
      size={size}
      icon={mine ? Square : Mic}
      className={mine && !transcribing ? "mic live" : "mic"}
      pressed={mine && !transcribing}
      busy={transcribing}
      disabled={disabled || (current !== null && !mine)}
      kbd={keys}
      tip={mine ? t("voice.stopTip") : ready ? (hint ? `${hint}. ${t("voice.micTip")}` : t("voice.micTip")) : t("voice.micSetupTip")}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        // A press while this mic is listening is the click that stops it, on release.
        press.current = { at: Date.now(), started: !mine };
        if (!mine) controller?.begin(target);
      }}
      onPointerUp={(event) => {
        const held = press.current;
        if (event.button !== 0 || !held) return;
        press.current = null;
        if (micRelease(held, Date.now()) === "latch") controller?.latch();
        else controller?.finish();
      }}
      onPointerCancel={() => {
        if (!press.current) return;
        press.current = null;
        controller?.finish();
      }}
      // Enter or Space on the focused button: a click, with no hold to measure.
      onClick={(event) => {
        if (event.detail === 0) toggle();
      }}
    />
  );
}
