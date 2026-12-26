// Non-focus-stealing proactive voice announcement card shown over any view when Watch fires.
// Keeps the microphone clearly marked closed until explicitly accepted (or explicit auto-listen opt-in).

import { AlarmClock, AudioLines, FolderOpen, Mic, MicOff, Phone, PhoneOff, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProactiveCallState } from "../shared/api.js";
import { IDLE_PROACTIVE_CALL } from "../shared/proactive-voice.js";
import { call, on } from "./api.js";
import { CallMeterCells } from "./call.js";
import { OverPage } from "./components/OverPage.js";
import { Button } from "./components/ui.js";
import type { Box } from "./floating.js";
import { useT } from "./i18n/index.js";
import { useShownText } from "./privacy.js";
import { useAction, useNav } from "./state.js";

const SNOOZE_CHOICES = [5, 15, 30, 60] as const;

let current: ProactiveCallState = IDLE_PROACTIVE_CALL;
const listeners = new Set<() => void>();
let wired = false;

function setProactive(next: ProactiveCallState): void {
  current = next;
  for (const listener of listeners) listener();
}

function wireProactive(): void {
  if (wired) return;
  wired = true;
  on("proactive-call", setProactive);
  void call("proactive.get").then(setProactive, () => undefined);
}

export function useProactiveCall(): ProactiveCallState {
  const [state, setState] = useState<ProactiveCallState>(() => {
    wireProactive();
    return current;
  });
  useEffect(() => {
    wireProactive();
    setState(current);
    const listener = () => setState(current);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return state;
}

export function ProactiveCallCard() {
  const state = useProactiveCall();
  if (state.phase === "idle" || state.phase === "ended" || state.phase === "missed") return null;
  return <ProactiveCardBody state={state} />;
}

function ProactiveCardBody({ state }: { state: ProactiveCallState }) {
  const t = useT();
  const shownText = useShownText();
  const { go } = useNav();
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box | null>(null);
  const [snoozing, setSnoozing] = useState(false);
  const [act, busy] = useAction(async (action: "accept" | "decline" | "end" | number) => {
    if (typeof action === "number") {
      await call("proactive.callSnooze", action, state.callId ?? undefined);
      setSnoozing(false);
    } else if (action === "accept") {
      await call("proactive.accept", state.callId ?? undefined);
    } else if (action === "decline") {
      await call("proactive.decline", state.callId ?? undefined);
    } else {
      await call("proactive.end", state.callId ?? undefined);
    }
  }, t("proactive.actionFailed"));

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      setBox((prev) =>
        prev && prev.left === left && prev.top === top && prev.right === right && prev.bottom === bottom
          ? prev
          : { left, top, right, bottom },
      );
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      watch.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const first = state.events[0];
  const openTarget = first?.workspaceId
    ? () => go({ view: "code", workspaceId: first.workspaceId, ...(first.ptyId ? { ptyId: first.ptyId } : {}) })
    : null;

  const message = shownText(state.text);

  return createPortal(
    <section
      ref={ref}
      className="proactive-call-wrap"
      role="status"
      aria-live="polite"
      aria-label={t("proactive.cardLabel")}
      data-testid="proactive-call-card"
    >
      <OverPage name="call" className="proactive-call-wrap" box={box}>
      <div className={`proactive-call-card${state.micOpen ? " is-listening" : ""}`}>
        <div className="proactive-call-head">
          <AudioLines size={12} className="proactive-call-icon" aria-hidden />
          <span className="grow truncate">
            {state.isTest ? t("proactive.testBadge") : t("proactive.title")}
            {first?.workspaceName && !state.isTest ? ` · ${shownText(first.workspaceName)}` : ""}
          </span>
          <span className={`proactive-mic-pill${state.micOpen ? " open" : ""}`} data-testid="proactive-mic-indicator">
            {state.micOpen ? <Mic size={10} aria-hidden /> : <MicOff size={10} aria-hidden />}
            <span>{state.micOpen ? t("proactive.micOpen") : t("proactive.micClosed")}</span>
          </span>
          {!state.micOpen && (
            <Button
              size="sm"
              variant="ghost"
              icon={X}
              className="proactive-call-close"
              aria-label={t("proactive.end")}
              tip={t("proactive.end")}
              disabled={busy}
              onClick={() => void act("end")}
            />
          )}
        </div>

        <p className="proactive-call-text selectable" title={message}>
          {message}
        </p>

        {state.micOpen && (
          <div className="proactive-call-meter">
            <CallMeterCells />
            <span className="truncate">{state.autoListenUsed ? t("proactive.autoListenActive") : t("proactive.listening")}</span>
          </div>
        )}

        {state.voiceFallback && <div className="proactive-call-fallback">{t("proactive.voiceFallback")}</div>}

        {state.events.length > 1 && (
          <div className="proactive-call-events">
            {state.events.map((event) => (
              <span key={event.id} className="viby-chip">
                {shownText(event.workspaceName || event.agentName || event.title)}
              </span>
            ))}
          </div>
        )}

        <div className="proactive-call-actions">
          {snoozing ? (
            <>
              {SNOOZE_CHOICES.map((minutes) => (
                <Button key={minutes} size="sm" disabled={busy} onClick={() => void act(minutes)}>
                  {t("proactive.snoozeFor", { minutes })}
                </Button>
              ))}
              <span className="grow" />
              <Button size="sm" variant="ghost" icon={X} aria-label={t("common.cancel")} tip={t("common.cancel")} onClick={() => setSnoozing(false)} />
            </>
          ) : (
            <>
              {openTarget && !state.isTest && (
                <Button size="sm" variant="ghost" icon={FolderOpen} aria-label={t("proactive.open")} tip={t("proactive.open")} onClick={openTarget} />
              )}
              <Button size="sm" variant="ghost" icon={AlarmClock} aria-label={t("proactive.snooze")} tip={t("proactive.snooze")} disabled={busy} onClick={() => setSnoozing(true)} />
              <span className="grow" />
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act("decline")}>
                {t("proactive.decline")}
              </Button>
              {state.micOpen ? (
                <Button size="sm" variant="danger" icon={PhoneOff} disabled={busy} onClick={() => void act("end")}>
                  {t("proactive.end")}
                </Button>
              ) : (
                <Button size="sm" variant="primary" icon={Phone} disabled={busy || state.isTest} onClick={() => void act("accept")}>
                  {t("proactive.accept")}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      </OverPage>
    </section>,
    document.body,
  );
}
