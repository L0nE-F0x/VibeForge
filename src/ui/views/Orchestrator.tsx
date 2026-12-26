import {
  ArrowDown,
  AudioLines,
  BellRing,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  ExternalLink,
  GitBranch,
  Info,
  Keyboard,
  Mic,
  MicOff,
  PhoneOff,
  Square,
  X,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  CallState,
  Engine,
  LiveSession,
  MaestroCopy,
  OrchestratorActivity,
  OrchestratorSettings,
  OrchestratorStep,
  OrchestratorTurn,
  OrchestratorView as View,
  Settings,
  SettingsPatch,
} from "../../shared/api.js";
import { isAntigravity } from "../../shared/antigravity.js";
import { cleanModel, effortForModel, plannerEfforts, modelOwnEffort, type PlannerModel } from "../../shared/launch-options.js";
import { LOCAL_ENGINE_ID, isLocalConfigured, vibyLocalModel, vibyPlannerPatch } from "../../shared/local.js";
import { CONFIRMED_KEY, isAside, plannerChoices, plannerFor } from "../../shared/orchestrator.js";
import { countObjectiveItems, type VibyObjective } from "../../shared/orchestrator-objective.js";
import { call, useEngines, useLive, useOrchestrator, useSettings, useWorkspaces } from "../api.js";
import { CallButton, CallMeterCells, callMood, LiveVibySprite, useCall, useCallControl, useCallToggle, useUnreadSaid, workingLineText } from "../call.js";
import { useAntigravityPlannerCheck } from "../components/AntigravityNote.js";
import { VibySprite } from "../components/Pixel.js";
import { tipProps } from "../components/Tooltip.js";
import { Button, Input, Modal, Notice, Popover, Spinner, cx, useOverlayStack } from "../components/ui.js";
import { usePlannerModels } from "../planner-models.js";
import { readDraft, seedDraft } from "../drafts.js";
import { useT, type Key } from "../i18n/index.js";
import { overlayOpen } from "../overlays.js";
import { shortcutKeys } from "../shortcuts.js";
import { besideSpot, boxOf, type Layer } from "../floating.js";
import { useAction, useDockArea, useLayer, useNav, useToast } from "../state.js";
import { useVoiceStatus } from "../voice.js";
import { CopyList, CopySheet } from "./OrchestratorCopies.js";
import { NoteTurnView, type OrchestratorLookups, OrchestratorLookupsContext, TurnChips } from "./orchestrator/OrchestratorChips.js";
import { WaitingConfirm } from "./orchestrator/OrchestratorConfirm.js";
import { RemoteButton, RunningPill, ThreadsButton, VibyMemorySheet, VibyMoreButton } from "./orchestrator/OrchestratorTopTools.js";
import { RambleInboxButton, RambleInboxSheet } from "./orchestrator/RambleInbox.js";
import { ReactionRow } from "./orchestrator/Reactions.js";
import { ReminderButton, ReminderList } from "./orchestrator/Reminders.js";
import { isCodingCli, LeaveBar } from "./orchestrator/shared.js";
import { TranscriptContextMenu, useTranscriptCopy } from "./orchestrator/TranscriptCopy.js";
import { ProactiveModal, WatchButton, WatchStrip } from "./orchestrator/Watch.js";
import { useShownBranch, useShownText } from "../privacy.js";
import { ATTACH_VIBY_IMAGE_EVENT, hasQueuedVibyAttachments, VibyComposer } from "./orchestrator/VibyComposer.js";

// Viby: a voice-call-first panel where the call is the whole panel, words land live as spoken,
// active work shows as a single thin line, and completed steps settle into tappable chips under
// Viby's reply. Ctrl+Shift+O opens a compact keyboard-first drawer over Code sharing the same thread.

export { OPEN_ORCHESTRATOR_EVENT } from "../events.js";
export const THREAD_WINDOW_SIZE = 40;
export const STICKY_SCROLL_THRESHOLD_PX = 60;
const DRAFT_KEY = "orchestrator";
const EMPTY_COPIES: MaestroCopy[] = [];

export { useOrchestrator, workingLineText };

/** Short summary of what Viby can currently see on this machine, isolated so useLive() never re-renders OrchestratorView. */
const SeesLine = memo(function SeesLine() {
  const t = useT();
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const live = useLive().data ?? [];
  const copies = useOrchestrator().data?.copies ?? EMPTY_COPIES;
  const copyIds = new Set(copies.map((item) => item.openedWorkspaceId).filter(Boolean));
  const ownWorkspaces = workspaces.filter((item) => !copyIds.has(item.id));
  const clis = live.filter(isCodingCli);
  const active = clis.length > 0;
  const text =
    ownWorkspaces.length === 0 && clis.length === 0 && copies.length === 0
      ? t("orch.sees.empty")
      : [
          t.count("orch.sees.workspaces", ownWorkspaces.length),
          clis.length > 0 ? t.count("orch.sees.clis", clis.length) : t("orch.sees.noClis"),
          ...(copies.length > 0 ? [t.count("orch.reviewCount", copies.length)] : []),
        ].join(" · ");
  return (
    <p className="viby-sees">
      {active && <span className="viby-dot working" aria-hidden />}
      <span>{text}</span>
    </p>
  );
});

/** Self-contained elapsed timer (e.g. `2.4s`) so ticks never re-render the surrounding thread. */
function ElapsedTimer({ active = true }: { active?: boolean }) {
  const startedAt = useRef(Date.now());
  const [elapsedMs, setElapsedMs] = useState(0);
  useEffect(() => {
    if (!active) return;
    startedAt.current = Date.now();
    setElapsedMs(0);
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt.current);
    }, 200);
    return () => window.clearInterval(timer);
  }, [active]);
  if (!active || elapsedMs < 200) return null;
  return <span className="faint mono small">{(elapsedMs / 1000).toFixed(1)}s</span>;
}

/** Compute 1-based `current/total` progress for a running multi-step plan. */
export function runningPlanProgress(steps: readonly OrchestratorStep[] | undefined): { current: number; total: number } | null {
  if (!steps || steps.length <= 1) return null;
  const total = steps.length;
  const runningIdx = steps.findIndex((step) => step.state === "running");
  if (runningIdx >= 0) return { current: runningIdx + 1, total };
  const settled = steps.filter((step) => step.state === "done" || step.state === "failed" || step.state === "skipped").length;
  return { current: Math.min(total, settled + 1), total };
}

/** Monotonic multi-chunk speech reveal ratio so SpokenText never snaps backward when chunks update. */
export function computeSpokenProgress({
  now,
  arrivedAt,
  turnStartedAt,
  speechStartedAt,
  speechDurationMs,
  textLength,
  prevRatio,
}: {
  now: number;
  arrivedAt: number;
  turnStartedAt: number;
  speechStartedAt?: number;
  speechDurationMs?: number;
  textLength: number;
  prevRatio: number;
}): { ratio: number; nextTurnStartedAt: number } {
  const earliestStart =
    turnStartedAt > 0
      ? speechStartedAt && speechStartedAt > 0
        ? Math.min(turnStartedAt, speechStartedAt)
        : turnStartedAt
      : speechStartedAt && speechStartedAt > 0
        ? speechStartedAt
        : arrivedAt;
  const estimatedTotalMs = Math.max(900, textLength * 55);
  const duration = speechDurationMs && speechDurationMs > 0 ? Math.max(speechDurationMs, estimatedTotalMs) : estimatedTotalMs;
  const raw = Math.min(1, Math.max(0.06, (now - earliestStart) / duration));
  const ratio = Math.min(1, Math.max(prevRatio, raw));
  return { ratio, nextTurnStartedAt: earliestStart };
}

// ------------------------------------------------------------------ the full Vibe tab

export function OrchestratorView() {
  const t = useT();
  const { route, go } = useNav();
  const { fail } = useToast();
  const view = useOrchestrator().data;
  const settings = useSettings().data;
  const engines = useEngines().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const voiceStatus = useVoiceStatus().data;
  const callState = useCall();
  const toggleCall = useCallToggle();
  const callShortcut = shortcutKeys("app.call");
  const [clear] = useAction(async () => call("orchestrator.clear"), t("orch.failed"));
  const [reviewAnchor, setReviewAnchor] = useState<HTMLElement | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [rambleOpen, setRambleOpen] = useState(false);
  const [proactiveOpen, setProactiveOpen] = useState(false);
  const [remindersOpen, setRemindersOpen] = useState(false);
  // Typing and calling sit side by side: the message box is open whenever there is no call.
  const [typingOpen, setTypingOpen] = useState(() => !callState.on || Boolean(readDraft<string>(DRAFT_KEY)?.trim()) || hasQueuedVibyAttachments());
  const voiceReady = voiceStatus ? voiceStatus.ready : null;

  useEffect(() => {
    const openForAttachment = () => setTypingOpen(true);
    window.addEventListener(ATTACH_VIBY_IMAGE_EVENT, openForAttachment);
    return () => window.removeEventListener(ATTACH_VIBY_IMAGE_EVENT, openForAttachment);
  }, []);

  // Starting a call tucks the keyboard box away unless a half-typed draft is sitting in it;
  // hanging up brings it back.
  const prevOn = useRef(callState.on);
  useEffect(() => {
    if (callState.on && !prevOn.current && !readDraft<string>(DRAFT_KEY)?.trim()) setTypingOpen(false);
    if (!callState.on && prevOn.current) setTypingOpen(true);
    prevOn.current = callState.on;
  }, [callState.on]);

  // Typing a printable key anywhere in the Vibe panel opens the message box when you can't talk.
  useEffect(() => {
    if (typingOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || overlayOpen()) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName))) return;
      if (event.key.length === 1 && event.key.trim() !== "") {
        // The key that opened the box is the first letter typed in it, not lost on the page behind.
        event.preventDefault();
        seedDraft(DRAFT_KEY, (readDraft<string>(DRAFT_KEY) ?? "") + event.key);
        setTypingOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [typingOpen]);

  const engineId = view?.engineId ?? plannerFor(settings?.orchestrator.engine ?? "", engines) ?? settings?.orchestrator.engine ?? "";
  useLocalContextProbe(engineId, settings);
  const turns = view?.turns ?? [];
  const copies = view?.copies ?? EMPTY_COPIES;
  const activeReminders = (view?.reminders ?? []).filter((item) => !item.doneAt);
  const rambleCount = view?.rambleCount ?? 0;
  const waitingTurnId = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].plan === "waiting") return turns[i].id;
    }
    return null;
  }, [turns]);
  const emptyBeforeCall = !callState.on && turns.length === 0 && !view?.thinking;
  // The last copy applied or discarded removes the pill: forget its anchor too, or the popover would
  // open by itself (on a detached button, in the corner) when the next copy appears.
  useEffect(() => {
    if (copies.length === 0) setReviewAnchor(null);
  }, [copies.length]);

  const handleRunWaiting = useCallback(
    (id: string) => void call("orchestrator.run", id).catch((error: unknown) => fail(error, t("orch.failed"))),
    [fail, t],
  );
  const handleSend = useCallback(
    async (text: string, images?: string[]) => {
      try {
        await call("orchestrator.ask", text, images);
        return true;
      } catch (error: unknown) {
        fail(error, t("orch.failed"));
        return false;
      }
    },
    [fail, t],
  );

  const composer = (
    <VibyComposer
      placeholder={t("orch.typePlaceholder")}
      busy={view?.thinking}
      disabled={!view}
      autoFocus
      sendLabel={t("common.send")}
      voiceLabel={t("orch.title")}
      draftKey={DRAFT_KEY}
      keepKey="orchestrator"
      waitingTurnId={waitingTurnId}
      onRunWaiting={handleRunWaiting}
      onEscape={!emptyBeforeCall ? () => setTypingOpen(false) : undefined}
      onSend={handleSend}
    />
  );

  return (
    <div className={`view viby-view${callState.on ? " in-call" : ""}`} data-viby-off-limits>
      <div className="viby-top">
        <PlannerModelLabel engineId={engineId} locked={callState.on} />
        <span className="grow" />
        <RunningPill />
        <WatchButton />
        {activeReminders.length > 0 && <ReminderButton />}
        <RemoteButton onlyWhenActive />
        {copies.length > 0 && (
          <button
            type="button"
            className="viby-chip review-pill"
            aria-expanded={Boolean(reviewAnchor)}
            onClick={(event) => setReviewAnchor(reviewAnchor ? null : event.currentTarget)}
          >
            <GitBranch size={12} />
            <span>{t.count("orch.reviewCount", copies.length)}</span>
          </button>
        )}
        {rambleCount > 0 && <RambleInboxButton count={rambleCount} onOpen={() => setRambleOpen(true)} />}
        <ThreadsButton />
        <VibyMoreButton
          hasMemory={view?.hasMemory}
          rambleCount={rambleCount}
          reminderCount={activeReminders.length}
          canNew={!callState.on && turns.length > 0}
          onOpenProactive={() => setProactiveOpen(true)}
          onOpenReminders={() => setRemindersOpen(true)}
          onOpenRambles={() => setRambleOpen(true)}
          onOpenMemory={() => setMemoryOpen(true)}
          onNew={() => void clear()}
        />
      </div>
      <WatchStrip />
      <ObjectiveStrip objective={view?.objective} />

      {reviewAnchor && copies.length > 0 && (
        <Popover anchor={reviewAnchor} align="end" onClose={() => setReviewAnchor(null)}>
          <div className="viby-review-popover">
            <CopyList copies={copies} workspaces={workspaces} onPick={() => setReviewAnchor(null)} />
          </div>
        </Popover>
      )}
      {proactiveOpen && <ProactiveModal onClose={() => setProactiveOpen(false)} />}
      {remindersOpen && (
        <Modal title={t("reminder.title")} icon={BellRing} onClose={() => setRemindersOpen(false)}>
          <ReminderList reminders={activeReminders} />
        </Modal>
      )}
      {memoryOpen && <VibyMemorySheet onClose={() => setMemoryOpen(false)} />}
      {rambleOpen && <RambleInboxSheet onClose={() => setRambleOpen(false)} onLoad={() => setTypingOpen(true)} />}
      {engineId === LOCAL_ENGINE_ID && view?.localContextWarning && (
        <div style={{ padding: "0 14px 8px" }}>
          <Notice tone="warn">
            <div className="hstack wrap" style={{ gap: 8 }}>
              <span className="grow">
                {t("orch.localSmallContext", {
                  ctx: view.localContextWarning.contextLength.toLocaleString(t.language),
                  needed: view.localContextWarning.neededTokens.toLocaleString(t.language),
                })}
              </span>
              <Button size="sm" onClick={() => go({ view: "settings", section: "local" })}>
                {t("local.title")}
              </Button>
            </div>
          </Notice>
        </div>
      )}

      {emptyBeforeCall ? (
        <div className="viby-empty">
          <div className="viby-stage">
            <div className="viby-hero">
              <div className="viby-hero-aura">
                <VibySprite mood="idle" size={72} label={t("orch.title")} className="viby-hero-sprite" />
              </div>
              <SeesLine />
            </div>
            {view && !view.engineReady ? (
              <div className="orch-problem">
                <CircleAlert size={14} />
                <span className="grow">{t("orch.notReady")}</span>
                <Button size="sm" onClick={() => go({ view: "settings", section: "orchestrator" })}>
                  {t("orch.openSettings")}
                </Button>
              </div>
            ) : (
              <div className="viby-call-group">
                <button
                  type="button"
                  className="viby-call-hero"
                  {...tipProps(t("call.startTip"), { kbd: callShortcut })}
                  onClick={toggleCall}
                >
                  <AudioLines size={16} strokeWidth={2} className="viby-call-icon" />
                  <span>{t("call.start")}</span>
                  {callShortcut && <kbd className="viby-call-kbd">{callShortcut}</kbd>}
                </button>
                {voiceReady === false && (
                  <button type="button" className="viby-voice-setup" onClick={() => go({ view: "settings", section: "voice" })}>
                    {t("orch.voiceSetup")}
                  </button>
                )}
              </div>
            )}
            <div className="viby-composer-wrap viby-empty-composer">{composer}</div>
          </div>
        </div>
      ) : (
        <ConversationStream view={view} callState={callState} />
      )}

      {!emptyBeforeCall && (
        <div className="viby-bottom">
          {typingOpen && (
            <div className="viby-composer-wrap">
              <div className="viby-composer-inner">
                {composer}
                {callState.on && <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} onClick={() => setTypingOpen(false)} />}
              </div>
            </div>
          )}

          {callState.on ? (
            <LiveCallDock
              callState={callState}
              activity={callState.phase === "thinking" ? view?.activity : null}
              typingOpen={typingOpen}
              onToggleTyping={() => setTypingOpen((open) => !open)}
            />
          ) : (
            <div className="viby-after-dock">
              <button
                type="button"
                className="viby-call-again"
                {...tipProps(t("call.startTip"), { kbd: callShortcut })}
                onClick={toggleCall}
              >
                <AudioLines size={15} strokeWidth={2} className="viby-call-icon" />
                <span>{t("call.start")}</span>
              </button>
              <Button
                size="sm"
                variant="ghost"
                icon={Keyboard}
                pressed={typingOpen}
                tip={t("orch.typeToggle")}
                onClick={() => setTypingOpen((open) => !open)}
              />
            </div>
          )}
        </div>
      )}

      {route.view === "orchestrator" && route.copyId && <CopySheet copyId={route.copyId} copies={view?.copies} />}
    </div>
  );
}

// ------------------------------------------------------------------ Ctrl+Shift+O over Code

/** Quick keyboard-first drawer over any view, sharing Viby's exact conversation and action chips. */
export function OrchestratorBar({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { go } = useNav();
  const { fail } = useToast();
  const view = useOrchestrator().data;
  const settings = useSettings().data;
  const engines = useEngines().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const callState = useCall();
  const box = useRef<HTMLDivElement>(null);
  const [reviewAnchor, setReviewAnchor] = useState<HTMLElement | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [rambleOpen, setRambleOpen] = useState(false);
  const [proactiveOpen, setProactiveOpen] = useState(false);
  const [remindersOpen, setRemindersOpen] = useState(false);
  const [clearBar] = useAction(async () => call("orchestrator.clear"), t("orch.failed"));
  // Over a live page the panel goes beside it, so you can keep looking at what you ask about.
  const page = useDockArea();
  const spot = besideSpot({ width: window.innerWidth, height: window.innerHeight }, page);
  const beside = spot !== null;
  const [layer, setLayer] = useState<Layer | null>(null);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !beside) {
      setLayer("window");
      return;
    }
    const measure = () => {
      const next = boxOf(node.getBoundingClientRect());
      // The whole side it is on, so the page keeps its shape as the conversation grows.
      setLayer({ ...next, top: 0, bottom: window.innerHeight });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [beside, spot?.left, spot?.width]);
  useLayer(layer, layer !== "window");
  useOverlayStack(box, onClose);
  const engineId = view?.engineId ?? plannerFor(settings?.orchestrator.engine ?? "", engines) ?? settings?.orchestrator.engine ?? "";
  useLocalContextProbe(engineId, settings);
  const turns = view?.turns ?? [];
  const copies = view?.copies ?? EMPTY_COPIES;
  const activeReminders = (view?.reminders ?? []).filter((item) => !item.doneAt);
  const rambleCount = view?.rambleCount ?? 0;
  const waitingTurnId = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].plan === "waiting") return turns[i].id;
    }
    return null;
  }, [turns]);
  useEffect(() => {
    if (copies.length === 0) setReviewAnchor(null);
  }, [copies.length]);

  const handleRunWaiting = useCallback(
    (id: string) => void call("orchestrator.run", id).catch((error: unknown) => fail(error, t("orch.failed"))),
    [fail, t],
  );
  const handleSend = useCallback(
    async (text: string, images?: string[]) => {
      try {
        await call("orchestrator.ask", text, images);
        return true;
      } catch (error: unknown) {
        fail(error, t("orch.failed"));
        return false;
      }
    },
    [fail, t],
  );

  return createPortal(
    <div className={cx("scrim switcher-scrim", beside && "beside")} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={box} className="switcher orch-bar" style={spot ? { left: spot.left, width: spot.width } : undefined} role="dialog" aria-modal aria-label={t("orch.title")} tabIndex={-1}>
        {/* Two rows: what Viby is and where to take it, then what it plans with and what is running. */}
        <div className="orch-bar-head">
          <div className="orch-bar-row">
            <LiveVibySprite mood={callMood(callState)} size={18} active={callState.on} />
            <strong className="truncate">{t("orch.title")}</strong>
            <span className="grow" />
            <CallButton />
            <ThreadsButton />
            <VibyMoreButton
              hasMemory={view?.hasMemory}
              rambleCount={rambleCount}
              reminderCount={activeReminders.length}
              canNew={!callState.on && turns.length > 0}
              onOpenProactive={() => setProactiveOpen(true)}
              onOpenReminders={() => setRemindersOpen(true)}
              onOpenRambles={() => setRambleOpen(true)}
              onOpenMemory={() => setMemoryOpen(true)}
              onNew={() => void clearBar()}
            />
            <Button
              size="sm"
              variant="ghost"
              icon={ExternalLink}
              onClick={() => {
                onClose();
                go({ view: "orchestrator" });
              }}
            >
              {t("orch.openView")}
            </Button>
            <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} kbd={shortcutKeys("overlay.close")} onClick={onClose} />
          </div>
          <div className="orch-bar-row">
            <PlannerModelLabel engineId={engineId} locked={callState.on} />
            <span className="grow" />
            <RunningPill />
            <WatchButton />
            {activeReminders.length > 0 && <ReminderButton />}
            <RemoteButton onlyWhenActive />
            {rambleCount > 0 && <RambleInboxButton count={rambleCount} onOpen={() => setRambleOpen(true)} />}
            {copies.length > 0 && (
              <button
                type="button"
                className="viby-chip review-pill"
                aria-expanded={Boolean(reviewAnchor)}
                onClick={(event) => setReviewAnchor(reviewAnchor ? null : event.currentTarget)}
              >
                <GitBranch size={12} />
                <span>{t.count("orch.reviewCount", copies.length)}</span>
              </button>
            )}
          </div>
        </div>
        {reviewAnchor && copies.length > 0 && (
          <Popover anchor={reviewAnchor} align="end" onClose={() => setReviewAnchor(null)}>
            <div className="viby-review-popover">
              <CopyList
                copies={copies}
                workspaces={workspaces}
                onPick={() => {
                  setReviewAnchor(null);
                  onClose();
                }}
              />
            </div>
          </Popover>
        )}
        {engineId === LOCAL_ENGINE_ID && view?.localContextWarning && (
          <div style={{ padding: "0 12px 6px" }}>
            <Notice tone="warn">
              <div className="hstack wrap" style={{ gap: 8 }}>
                <span className="grow">
                  {t("orch.localSmallContext", {
                    ctx: view.localContextWarning.contextLength.toLocaleString(t.language),
                    needed: view.localContextWarning.neededTokens.toLocaleString(t.language),
                  })}
                </span>
                <Button
                  size="sm"
                  onClick={() => {
                    onClose();
                    go({ view: "settings", section: "local" });
                  }}
                >
                  {t("local.title")}
                </Button>
              </div>
            </Notice>
          </div>
        )}
        {proactiveOpen && <ProactiveModal onClose={() => setProactiveOpen(false)} />}
        {remindersOpen && (
          <Modal title={t("reminder.title")} icon={BellRing} onClose={() => setRemindersOpen(false)}>
            <ReminderList reminders={activeReminders} />
          </Modal>
        )}
        {memoryOpen && <VibyMemorySheet onClose={() => setMemoryOpen(false)} />}
        {rambleOpen && <RambleInboxSheet onClose={() => setRambleOpen(false)} />}
        <LeaveBar.Provider value={onClose}>
          <WatchStrip />
          <ObjectiveStrip objective={view?.objective} />
          <ConversationStream view={view} callState={callState} compact />
          <VibyComposer
            placeholder={t("orch.typePlaceholder")}
            busy={view?.thinking}
            disabled={!view}
            autoFocus
            sendLabel={t("common.send")}
            voiceLabel={t("orch.title")}
            draftKey={DRAFT_KEY}
            keepKey="orchestrator"
            waitingTurnId={waitingTurnId}
            onRunWaiting={handleRunWaiting}
            onEscape={onClose}
            onSend={handleSend}
          />
        </LeaveBar.Provider>
      </div>
    </div>,
    document.body,
  );
}

/** Compact collapsible strip showing active multi-step objective progress (verified, running, left, blocked/failed). */
function ObjectiveStrip({ objective }: { objective?: VibyObjective | null }) {
  const t = useT();
  const shownText = useShownText();
  const id = useId();
  const [open, setOpen] = useState(false);

  if (
    !objective ||
    !objective.items.length ||
    objective.status === "completed" ||
    objective.status === "cancelled"
  ) {
    return null;
  }

  const counts = countObjectiveItems(objective);
  const pendingCount = counts.pending + counts.running;
  const statusKey: Key =
    objective.status === "waiting_approval"
      ? "orch.objective.waiting"
      : objective.status === "partial"
        ? "orch.objective.partial"
        : objective.status === "blocked"
          ? "orch.objective.blocked"
          : "orch.objective.running";

  return (
    <div className="watch-strip" data-testid="viby-objective-strip">
      <div className="watch-row">
        <button
          type="button"
          className="watch-head"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen((prev) => !prev)}
        >
          {objective.status === "running" ? (
            <Spinner />
          ) : (
            <CircleAlert size={13} className={objective.status === "blocked" || objective.status === "partial" ? "orch-warn" : undefined} />
          )}
          <span className="watch-says">
            <strong>{t(statusKey)}</strong>
            {counts.verified > 0 && <span>{t("orch.objective.verified", { count: counts.verified })}</span>}
            {counts.started > 0 && <span>{t("orch.objective.started", { count: counts.started })}</span>}
            {pendingCount > 0 && <span className="faint">{t("orch.objective.pending", { count: pendingCount })}</span>}
            {counts.blocked > 0 && <span className="orch-warn">{t("orch.objective.blockedCount", { count: counts.blocked })}</span>}
            {counts.failed > 0 && <span className="orch-warn">{t("orch.objective.failed", { count: counts.failed })}</span>}
          </span>
          <ChevronDown size={13} className="watch-chevron" />
        </button>
      </div>
      {open && (
        <div className="watch-details" id={id}>
          <div className="watch-parts">
            {objective.items.map((item) => {
              const note = item.needsHuman || item.reason || item.verification;
              const isProblem = item.state === "failed" || item.state === "blocked";
              return (
                <div key={item.id} className="watch-line">
                  {item.state === "verified" ? (
                    <Check size={12} />
                  ) : isProblem ? (
                    <CircleAlert size={12} className="orch-warn" />
                  ) : (
                    <span className={`viby-dot${item.state === "running" || item.state === "started" ? " working" : ""}`} aria-hidden />
                  )}
                  <span className="truncate">{shownText(item.label)}</span>
                  {note && <span className={isProblem ? "orch-warn truncate" : "faint truncate"}>{shownText(note)}</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ between-calls model label

function useLocalContextProbe(engineId: string, settings: Settings | undefined) {
  const url = settings?.local.url ?? "";
  const model = settings ? vibyLocalModel(settings.local) : "";
  useEffect(() => {
    if (engineId !== LOCAL_ENGINE_ID || !url) return;
    void call("local.probe", url).catch(() => undefined);
  }, [engineId, url, model]);
}

function PlannerModelLabel({ engineId, locked }: { engineId: string; locked: boolean }) {
  const t = useT();
  const settings = useSettings().data;
  const engines = useEngines().data ?? [];
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [save] = useAction(async (patch: SettingsPatch) => call("settings.save", patch), t("settings.saveFailed"));

  const isLocal = engineId === LOCAL_ENGINE_ID;
  const engine = engines.find((item) => item.id === engineId);
  const { models, loading } = usePlannerModels(engine, Boolean(anchor));
  const engineLabel = isLocal ? t("local.title") : (engine?.label ?? (engineId || t("orch.title")));
  const chosenModel = isLocal
    ? (settings ? vibyLocalModel(settings.local) : "")
    : (settings && engineId === settings.orchestrator.engine ? settings.orchestrator.model : "");
  const modelLabel = chosenModel || t("orch.modelDefault");
  // With Local mode on, say plainly whether Viby went along to Local or stayed on the cloud.
  const localMode = Boolean(settings?.local.enabled && settings.local.active);
  const routeTag = localMode && !isLocal && (
    <>
      <span className="faint">·</span>
      <span className="faint">{t("rail.cloud")}</span>
    </>
  );
  const routeTip = [localMode ? (isLocal ? t("orch.routeLocalTip") : t("orch.routeCloudTip")) : "", !isLocal && isAntigravity(engine) ? t("agy.plannerNotice") : ""]
    .filter(Boolean)
    .join(" ");
  // Antigravity as planner carries a subtle terms note wherever its name shows (src/shared/antigravity.ts).
  const termsMark = !isLocal && isAntigravity(engine) && <Info size={12} className="faint" />;
  // A call starting while the popover is open closes it for good, rather than it coming back on hang-up.
  useEffect(() => {
    if (locked) setAnchor(null);
  }, [locked]);

  const effortPick = !isLocal && engine && settings && (
    <PlannerEffortLabel engine={engine} models={models} current={settings.orchestrator} onSave={(orchestrator) => void save({ orchestrator })} />
  );

  if (locked) {
    return (
      <>
        <span className="viby-model locked" {...tipProps(routeTip ? `${t("orch.modelLocked")} ${routeTip}` : t("orch.modelLocked"))}>
          {termsMark}
          <span>{engineLabel}</span>
          <span className="faint">·</span>
          <span className="mono">{modelLabel}</span>
          {routeTag}
        </span>
        {effortPick}
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        className="viby-model"
        aria-expanded={Boolean(anchor)}
        {...tipProps(routeTip ? `${t("orch.plannerTip")} ${routeTip}` : t("orch.plannerTip"))}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        {termsMark}
        <span>{engineLabel}</span>
        <span className="faint">·</span>
        <span className="mono">{modelLabel}</span>
        {routeTag}
        <ChevronDown size={12} className="faint" />
      </button>
      {anchor && settings && (
        <ModelPopover
          models={models}
          loading={loading}
          anchor={anchor}
          engineId={engineId}
          current={settings.orchestrator}
          local={settings.local}
          engines={engines}
          onSave={(next) => void save(next)}
          onClose={() => setAnchor(null)}
        />
      )}
      {effortPick}
    </>
  );
}

/**
 * The planner's reasoning effort, beside its model: only the levels that CLI takes (none, and no
 * button, for one without an effort option). It is read on every turn, typed or spoken, so it can
 * change during a call too.
 */
function PlannerEffortLabel({ engine, models, current, onSave }: { engine: Engine; models: PlannerModel[]; current: OrchestratorSettings; onSave: (next: OrchestratorSettings) => void }) {
  const t = useT();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const mine = engine.id === current.engine;
  const levels = plannerEfforts(engine, mine ? current.model : "", models);
  const chosen = mine ? (current.effort ?? "") : "";
  if (!levels.length && !chosen) return null;
  // Left empty, it plans at low, or at the level an Antigravity model names itself.
  const shown = chosen || modelOwnEffort(engine, mine ? current.model : "") || "low";
  const pick = (effort: string) => {
    onSave({ ...current, engine: engine.id, model: mine ? current.model : "", effort });
    setAnchor(null);
  };
  return (
    <>
      <button
        type="button"
        className="viby-model short"
        aria-expanded={Boolean(anchor)}
        aria-label={t("orch.effort")}
        {...tipProps(t("orch.effortHint"))}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        <span className="mono">{t("orch.effortIs", { effort: shown })}</span>
        <ChevronDown size={12} className="faint" />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)}>
          <div className="viby-model-popover">
            <div className="list-label">{t("orch.effort")}</div>
            {["", ...(chosen && !levels.includes(chosen) ? [chosen] : []), ...levels].map((level) => (
              <button
                key={level || "default"}
                type="button"
                role="menuitemradio"
                aria-checked={chosen === level}
                className="menu-item"
                onClick={() => pick(level)}
              >
                <span className="viby-menu-check">{chosen === level && <Check size={13} />}</span>
                <span className={`grow truncate${level ? " mono" : ""}`}>{level ? t("orch.effortIs", { effort: level }) : t("orch.effortLowDefault")}</span>
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}

function ModelPopover({
  models,
  loading,
  anchor,
  engineId,
  current,
  local,
  engines,
  onSave,
  onClose,
}: {
  models: PlannerModel[];
  loading: boolean;
  anchor: HTMLElement;
  engineId: string;
  current: OrchestratorSettings;
  local: Settings["local"];
  engines: Engine[];
  onSave: (next: SettingsPatch) => void;
  onClose: () => void;
}) {
  const t = useT();
  const antigravityCheck = useAntigravityPlannerCheck();
  const localReady = Boolean(local.enabled && isLocalConfigured(local));
  // One row per CLI: model and effort have their own menus (plannerChoices).
  const planners = plannerChoices(engines, current.engine).map((item) => (item.id === LOCAL_ENGINE_ID ? { ...item, available: localReady } : item));
  if (local.enabled && !planners.some((item) => item.id === LOCAL_ENGINE_ID)) {
    planners.push({ id: LOCAL_ENGINE_ID, label: t("local.title"), bin: LOCAL_ENGINE_ID, args: [], available: localReady, path: null, local: true });
  }
  const isLocal = engineId === LOCAL_ENGINE_ID;
  const activeEngine = planners.find((item) => item.id === engineId);
  const activeModel = isLocal ? local.vibyModel : (engineId === current.engine ? current.model : "");
  // Another model keeps the effort only where it is still valid for it.
  const savePickedModel = (model: string) => {
    if (isLocal) {
      onSave({ local: { vibyModel: model } });
      return;
    }
    onSave({
      orchestrator: {
        ...current,
        engine: engineId,
        model,
        effort: activeEngine ? effortForModel(activeEngine, model, engineId === current.engine ? current.effort : "", models) : "",
      },
    });
  };
  const [custom, setCustom] = useState(false);
  const [typed, setTyped] = useState(activeModel);
  const listed = models.map((item) => item.id);
  const defaultLabel = isLocal ? t("local.vibySame") : t("orch.modelDefault");

  return (
    <Popover anchor={anchor} onClose={onClose}>
      <div className="viby-model-popover">
        <div className="list-label">{t("orch.planner")}</div>
        {local.enabled && local.active && (
          <div className="faint small" style={{ padding: "0 8px 4px", maxWidth: 260 }}>
            {isLocal ? t("orch.routeLocalTip") : t("orch.routeCloudTip")}
          </div>
        )}
        {planners.map((item) => {
          const selected = item.id === engineId;
          return (
            <button
              key={item.id}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              disabled={!item.available && !selected}
              className="menu-item"
              onClick={async () => {
                if (!(await antigravityCheck(item, engineId))) return;
                setCustom(false);
                setTyped("");
                const patch = vibyPlannerPatch(item.id, local, current);
                if (patch.orchestrator || patch.local) onSave(patch);
              }}
            >
              <span className="viby-menu-check">{selected && <Check size={13} />}</span>
              <span className="grow truncate">{item.id === LOCAL_ENGINE_ID ? t("local.title") : item.label}</span>
              {isAntigravity(item) && <span className="faint small">{t("agy.notAdvised")}</span>}
              {!item.available && <span className="faint small">{item.id === LOCAL_ENGINE_ID ? t("local.notReadyShort") : t("common.notOnPath")}</span>}
            </button>
          );
        })}

        <div className="list-label" style={{ marginTop: 6 }}>
          {t("orch.model")}
        </div>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={activeModel === "" && !custom}
          className="menu-item"
          onClick={() => {
            savePickedModel("");
            onClose();
          }}
        >
          <span className="viby-menu-check">{activeModel === "" && !custom && <Check size={13} />}</span>
          <span className="grow truncate">{defaultLabel}</span>
        </button>
        {activeModel && !listed.includes(activeModel) && (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!custom}
            className="menu-item"
            onClick={onClose}
          >
            <span className="viby-menu-check">{!custom && <Check size={13} />}</span>
            <span className="grow truncate mono">{activeModel}</span>
          </button>
        )}
        {listed.map((name) => {
          const selected = activeModel === name && !custom;
          return (
            <button
              key={name}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              className="menu-item"
              onClick={() => {
                savePickedModel(name);
                onClose();
              }}
            >
              <span className="viby-menu-check">{selected && <Check size={13} />}</span>
              <span className="grow truncate mono">{name}</span>
            </button>
          );
        })}
        {loading && <div className="faint small viby-menu-note">{t("orch.modelsLoading")}</div>}
        {custom ? (
          <div className="viby-model-custom">
            <Input
              className="mono"
              autoFocus
              value={typed}
              placeholder={t("orch.modelPlaceholder")}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  const cleaned = cleanModel(typed);
                  savePickedModel(cleaned);
                  onClose();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setCustom(false);
                }
              }}
            />
          </div>
        ) : (
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              setTyped(activeModel);
              setCustom(true);
            }}
          >
            <span className="viby-menu-check" />
            <span className="grow truncate">{t("orch.modelOther")}</span>
          </button>
        )}
      </div>
    </Popover>
  );
}

// ------------------------------------------------------------------ live call dock

function LiveCallDock({
  callState,
  activity,
  typingOpen,
  onToggleTyping,
}: {
  callState: CallState;
  activity?: OrchestratorActivity | null;
  typingOpen: boolean;
  onToggleTyping: () => void;
}) {
  const t = useT();
  const shownText = useShownText();
  const control = useCallControl();
  const mood = callMood(callState);
  const muted = Boolean(callState.muted);
  // The call bar is hidden in this tab, so a line nobody read aloud (an error above all) shows here.
  const unread = useUnreadSaid(callState);
  const stateLabel =
    mood === "speaking"
      ? t("call.state.speaking")
      : mood === "thinking"
        ? activity?.label
          ? shownText(workingLineText(activity, t))
          : t("call.state.thinking")
        : muted
          ? t("call.muted")
          : callState.waiting
            ? t("call.waitingGo")
            : t("call.state.listening");

  return (
    <div className={`viby-live-dock state-${mood}`} role="status" aria-live="polite">
      <div className="viby-live-inner">
        <LiveVibySprite mood={mood} size={28} active={callState.on} />
        <strong className="viby-live-label">{stateLabel}</strong>
        {mood === "listening" && <CallMeterCells />}
        {(mood === "speaking" || mood === "thinking") && callState.talkOver && !muted && (
          <span className="faint small truncate">{t("call.talkOverHint")}</span>
        )}
        {callState.phase === "listening" && unread && <span className="faint small truncate">{shownText(callState.said)}</span>}
        <span className="grow" />
        {callState.phase === "thinking" && (
          <Button size="sm" variant="ghost" icon={Square} onClick={() => control("orchestrator.stopThinking")}>
            {t("orch.stop")}
          </Button>
        )}
        {callState.phase === "speaking" && (
          <Button size="sm" variant="ghost" icon={Square} onClick={() => control("voice.silence")}>
            {t("voice.silence")}
          </Button>
        )}
        <Button size="sm" variant={muted ? "primary" : "ghost"} icon={muted ? Mic : MicOff} onClick={() => control("call.mute")}>
          {muted ? t("call.unmute") : t("call.mute")}
        </Button>
        <Button size="sm" variant="danger" icon={PhoneOff} tip={t("call.hangUpTip")} onClick={() => control("call.stop")}>
          {t("call.hangUp")}
        </Button>
        <Button size="sm" variant="ghost" icon={Keyboard} pressed={typingOpen} tip={t("orch.typeToggle")} onClick={onToggleTyping} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the conversation stream

/**
 * Stabilize the live PTY lookup map across background CLI `working` ticks: chips only read
 * existence, workspaceId, program, and title, so ignoring `working` flips prevents settled
 * thread turns and chips from re-rendering during CLI streaming.
 */
function useStableLiveMap(live: readonly LiveSession[]): ReadonlyMap<string, LiveSession> {
  const prevRef = useRef<{ sig: string; map: Map<string, LiveSession> } | null>(null);
  const sig = live.map((item) => `${item.ptyId}\0${item.workspaceId ?? ""}\0${item.program ?? ""}\0${item.title}`).join("\n");
  if (prevRef.current && prevRef.current.sig === sig) return prevRef.current.map;
  const map = new Map<string, LiveSession>();
  for (const item of live) map.set(item.ptyId, item);
  prevRef.current = { sig, map };
  return map;
}

function ConversationStream({
  view,
  callState,
  compact,
}: {
  view: View | undefined;
  callState: CallState;
  compact?: boolean;
}) {
  const t = useT();
  const shownText = useShownText();
  const { go } = useNav();
  const engines = useEngines().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const live = useLive().data ?? [];
  const copies = view?.copies ?? EMPTY_COPIES;
  const liveByPtyId = useStableLiveMap(live);

  const lookups = useMemo<OrchestratorLookups>(() => {
    const enginesById = new Map<string, Engine>();
    for (const item of engines) enginesById.set(item.id, item);
    const workspacesById = new Map(workspaces.map((item) => [item.id, item]));
    const copiesById = new Map<string, MaestroCopy>();
    const copiesByStepId = new Map<string, MaestroCopy>();
    for (const item of copies) {
      copiesById.set(item.id, item);
      if (item.stepId) copiesByStepId.set(item.stepId, item);
    }
    return { enginesById, workspacesById, liveByPtyId, copiesById, copiesByStepId };
  }, [engines, workspaces, liveByPtyId, copies]);

  const scroller = useRef<HTMLDivElement>(null);
  const copySelectedText = useCallback((text: string) => {
    void call("app.copyText", text).catch(() => undefined);
  }, []);
  const { contextMenu, onContextMenu, closeContextMenu } = useTranscriptCopy(scroller, copySelectedText);
  const stickToBottom = useRef(true);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [visibleCount, setVisibleCount] = useState(THREAD_WINDOW_SIZE);
  const expandAnchor = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  const turns = view?.turns ?? [];
  const activeThreadId = view?.activeThreadId ?? "";
  useEffect(() => {
    setVisibleCount(THREAD_WINDOW_SIZE);
    stickToBottom.current = true;
    setScrolledUp(false);
    closeContextMenu();
  }, [activeThreadId, closeContextMenu]);

  const from = turns.length - (compact ? 4 : visibleCount);
  // A CLI's question is shown for as long as it is open, however much came after it, and then with its answer.
  const asked = useRef(new Set<string>());
  const shown = useMemo(
    () =>
      turns.filter(({ id, note }, index) => {
        if (note?.crew?.pending) asked.current.add(id);
        return index >= from || asked.current.has(id);
      }),
    [turns, from],
  );
  const hiddenCount = compact ? 0 : turns.length - shown.length;
  // Auto-reply is for a CLI, not for a question: one card of each has the switch, its newest open question or else its newest card.
  const autoSwitches = useMemo(() => {
    const cards = new Map<string, string>();
    for (const { id, note } of shown) if (note?.crew && (note.crew.pending || !cards.has(note.ptyId))) cards.set(note.ptyId, id);
    return new Set(cards.values());
  }, [shown]);

  // Keep scroll position steady when expanding earlier turns.
  useLayoutEffect(() => {
    const snap = expandAnchor.current;
    const node = scroller.current;
    if (!snap || !node) return;
    expandAnchor.current = null;
    node.scrollTop = snap.scrollTop + (node.scrollHeight - snap.scrollHeight);
  }, [visibleCount]);

  const engineLabel = (view?.engineId && lookups.enginesById.get(view.engineId)?.label) || view?.engineId || "";
  const [stop] = useAction(async () => call("orchestrator.stopThinking"), t("orch.failed"));

  // Track which Viby turn arrived while a spoken call was active, so historical turns never re-animate.
  const initialLastId = useRef<string | null | undefined>(undefined);
  if (initialLastId.current === undefined && view) initialLastId.current = turns.at(-1)?.id ?? null;
  const newestVibyId = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].from === "vibeforge" && !isAside(turns[i])) return turns[i].id;
    }
    return null;
  }, [turns]);

  const showLiveUser =
    callState.on &&
    !callState.muted &&
    (callState.phase === "hearing" || (callState.phase === "transcribing" && !view?.thinking));

  const last = turns.at(-1);
  useEffect(() => {
    const node = scroller.current;
    if (node && stickToBottom.current) node.scrollTop = node.scrollHeight;
  }, [turns.length, last?.plan, last?.note?.crew?.passed, view?.thinking, view?.activity?.label, showLiveUser, callState.liveHeard]);

  const handleScroll = useCallback(() => {
    const node = scroller.current;
    if (!node) return;
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    const sticky = distanceFromBottom <= STICKY_SCROLL_THRESHOLD_PX;
    stickToBottom.current = sticky;
    setScrolledUp((prev) => (prev === !sticky ? prev : !sticky));
  }, []);

  const jumpToBottom = useCallback(() => {
    const node = scroller.current;
    stickToBottom.current = true;
    setScrolledUp(false);
    if (node) node.scrollTop = node.scrollHeight;
  }, []);

  const showEarlier = useCallback(() => {
    const node = scroller.current;
    if (node) expandAnchor.current = { scrollHeight: node.scrollHeight, scrollTop: node.scrollTop };
    stickToBottom.current = false;
    setVisibleCount((prev) => prev + THREAD_WINDOW_SIZE);
  }, []);

  return (
    <div className={`orch-turns${compact ? " compact" : ""}`} ref={scroller} onScroll={handleScroll} onContextMenu={onContextMenu}>
      <OrchestratorLookupsContext.Provider value={lookups}>
        <div className="viby-thread">
          {view && turns.length === 0 && !view.thinking && !showLiveUser && (
            <div className="viby-call-ready">
              {!compact && <LiveVibySprite mood={callMood(callState)} size={52} active={callState.on} />}
              <SeesLine />
            </div>
          )}
          {view && !view.engineReady && (
            <div className="orch-problem">
              <CircleAlert size={14} />
              <span className="grow">{t("orch.notReady")}</span>
              <Button size="sm" onClick={() => go({ view: "settings", section: "orchestrator" })}>
                {t("orch.openSettings")}
              </Button>
            </div>
          )}
          {hiddenCount > 0 && (
            <div className="hstack" style={{ justifyContent: "center" }}>
              <button type="button" className="viby-chip" onClick={showEarlier}>
                <ChevronUp size={12} />
                <span>Show earlier ({hiddenCount})</span>
              </button>
            </div>
          )}
          {shown.map((turn) => {
            const revealLive = Boolean(
              callState.on &&
                callState.spoken &&
                turn.id === newestVibyId &&
                turn.id !== initialLastId.current,
            );
            const turnEngineLabel = (turn.by && (lookups.enginesById.get(turn.by)?.label ?? turn.by)) || engineLabel;
            const turnActivity = turn.plan === "running" ? (view?.activity ?? null) : null;
            const turnCallOn = turn.plan === "waiting" ? callState.on : false;
            return (
              <TurnView
                key={turn.id}
                turn={turn}
                engineLabel={turnEngineLabel}
                activity={turnActivity}
                callState={revealLive ? callState : null}
                callOn={turnCallOn}
                revealLive={revealLive}
                autoSwitch={autoSwitches.has(turn.id)}
              />
            );
          })}
          {showLiveUser && (
            <div className="orch-turn from-you live-speaking">
              <span className="orch-said">
                {callState.liveHeard ? (
                  <>
                    {shownText(callState.liveHeard)}
                    <i className="viby-caret" aria-hidden />
                  </>
                ) : (
                  <span className="viby-wave" aria-hidden>
                    <i />
                    <i />
                    <i />
                  </span>
                )}
              </span>
            </div>
          )}
          {view?.thinking && (
            <div className="orch-turn from-vibeforge">
              <span className="viby-avatar">
                <VibySprite mood="thinking" size={22} />
              </span>
              <div className="viby-work-line grow">
                <Spinner />
                <span className="truncate">{shownText(workingLineText(view.activity, t))}</span>
                <ElapsedTimer active />
              </div>
              <Button size="sm" variant="ghost" icon={Square} onClick={() => void stop()}>
                {t("orch.stop")}
              </Button>
            </div>
          )}
        </div>
      </OrchestratorLookupsContext.Provider>
      {scrolledUp && (
        <div
          style={{
            position: "sticky",
            bottom: 8,
            height: 0,
            flexShrink: 0,
            overflow: "visible",
            display: "flex",
            justifyContent: "flex-end",
            alignItems: "flex-end",
            pointerEvents: "none",
            paddingRight: 4,
          }}
        >
          <button
            type="button"
            className="viby-chip action"
            style={{ pointerEvents: "auto" }}
            aria-label={t("common.next")}
            onClick={jumpToBottom}
          >
            <ArrowDown size={12} />
          </button>
        </div>
      )}
      {contextMenu && <TranscriptContextMenu menu={contextMenu} onCopy={copySelectedText} onClose={closeContextMenu} />}
    </div>
  );
}

const PROBLEM_KEY: Record<NonNullable<OrchestratorTurn["problem"]>, Key> = {
  noEngine: "orch.problem.noEngine",
  failed: "orch.problem.failed",
  unreadable: "orch.problem.unreadable",
  timeout: "orch.problem.timeout",
  stopped: "orch.problem.stopped",
  signIn: "orch.problem.signIn",
};

function TurnImages({ images }: { images: string[] }) {
  const t = useT();
  const [urls, setUrls] = useState<Record<string, string | null>>({});
  const [preview, setPreview] = useState<string | null>(null);
  const key = images.join("|");

  useEffect(() => {
    let canceled = false;
    void Promise.all(
      images.map(async (name) => {
        try {
          return [name, await call("orchestrator.imageData", name)] as const;
        } catch {
          return [name, null] as const;
        }
      }),
    ).then((entries) => {
      if (canceled) return;
      const next: Record<string, string | null> = {};
      for (const [name, url] of entries) next[name] = url;
      setUrls(next);
    });
    return () => {
      canceled = true;
    };
  }, [key]);

  const loaded = images.map((name) => ({ name, url: urls[name] })).filter((item): item is { name: string; url: string } => Boolean(item.url));
  if (!loaded.length) return null;

  return (
    <>
      <div className="orch-turn-images">
        {loaded.map((item) => (
          <button key={item.name} type="button" className="orch-turn-img-btn" onClick={() => setPreview(item.url)}>
            <img src={item.url} alt="" />
          </button>
        ))}
      </div>
      {preview && (
        <Modal title={t("orch.attachImage")} onClose={() => setPreview(null)} wide>
          <img className="orch-lightbox-img" src={preview} alt="" />
        </Modal>
      )}
    </>
  );
}

const TurnView = memo(function TurnView({
  turn,
  engineLabel,
  activity,
  callState,
  callOn,
  revealLive,
  autoSwitch,
}: {
  turn: OrchestratorTurn;
  engineLabel: string;
  activity: OrchestratorActivity | null | undefined;
  callState: CallState | null;
  callOn: boolean;
  revealLive: boolean;
  autoSwitch: boolean;
}) {
  const t = useT();
  // Stop ends a plan being carried out too, not only the thinking before it.
  const [stopPlan, stopping] = useAction(async () => call("orchestrator.stopThinking"), t("orch.failed"));
  // Streamer Mode: what was said either way can name folders, keys or addresses.
  const shownText = useShownText();
  const shownBranch = useShownBranch();

  if (turn.from === "you") {
    return (
      <div className="orch-turn from-you">
        {turn.images && turn.images.length > 0 && <TurnImages images={turn.images} />}
        {turn.text && <span className="orch-said">{shownText(turn.text)}</span>}
      </div>
    );
  }

  if (turn.note) return <NoteTurnView note={turn.note} at={turn.at} autoSwitch={autoSwitch} />;

  const running = turn.plan === "running";
  const speakingHere = revealLive && callState?.phase === "speaking";
  const spriteMood = speakingHere ? "speaking" : running ? "thinking" : "idle";
  const runningStep = running ? turn.steps?.find((step) => step.state === "running") : undefined;
  const progress = running ? runningPlanProgress(turn.steps) : null;
  const stepActivity: OrchestratorActivity | null =
    activity ?? (runningStep ? { kind: runningStep.kind, label: runningStep.name || shownBranch(runningStep.branch) || runningStep.asked || "" } : null);

  return (
    <div className="orch-turn from-vibeforge">
      <span className="viby-avatar">
        <VibySprite mood={spriteMood} size={22} animated={speakingHere || running} />
      </span>
      <div className="vstack grow" style={{ gap: 6, minWidth: 0 }}>
        {turn.problem ? (
          <span className="orch-problem-text">
            <CircleAlert size={13} /> {t(PROBLEM_KEY[turn.problem], { engine: engineLabel })}
            {turn.detail && <span className="orch-detail mono">{shownText(turn.detail)}</span>}
          </span>
        ) : (
          turn.text && <SpokenText text={turn.confirmed ? t(CONFIRMED_KEY[turn.confirmed]) : shownText(turn.text)} active={revealLive} callState={callState} />
        )}
        {running && (
          <div className="viby-work-line">
            <Spinner />
            {progress && (
              <span className="faint mono small">
                {progress.current}/{progress.total}
              </span>
            )}
            <span className="truncate">{shownText(workingLineText(stepActivity, t))}</span>
            <ElapsedTimer active />
            <Button size="sm" variant="ghost" icon={Square} busy={stopping} onClick={() => void stopPlan()}>
              {t("orch.stop")}
            </Button>
          </div>
        )}
        <TurnChips turn={turn} />
        {turn.steps && turn.plan === "waiting" && <WaitingConfirm turn={turn} callOn={callOn} />}
        {!running && !turn.problem && !isAside(turn) && <ReactionRow turn={turn} />}
      </div>
    </div>
  );
});

/** Reveals Viby's words progressively while Piper speaks them, snapping to full text once done or interrupted. */
function SpokenText({ text, active, callState }: { text: string; active: boolean; callState: CallState | null }) {
  const tokens = useMemo(() => text.trim().split(/(\s+)/), [text]);
  const arrivedAt = useRef(Date.now());
  const turnStartedAt = useRef(0);
  const maxRatio = useRef(active ? 0.06 : 1);
  const [shownTokens, setShownTokens] = useState(() => (active ? 1 : tokens.length));
  const settled = useRef(!active);

  const phase = callState?.phase;
  const speechStartedAt = callState?.speechStartedAt;
  const speechDurationMs = callState?.speechDurationMs;

  useEffect(() => {
    if (!active || settled.current) {
      setShownTokens(tokens.length);
      return;
    }
    // Wait up to 350ms for Piper to enter `speaking`; if it doesn't, show everything immediately.
    if (phase !== "speaking") {
      const grace = window.setTimeout(() => {
        settled.current = true;
        maxRatio.current = 1;
        setShownTokens(tokens.length);
      }, 350);
      return () => window.clearTimeout(grace);
    }
    const tick = () => {
      const progress = computeSpokenProgress({
        now: Date.now(),
        arrivedAt: arrivedAt.current,
        turnStartedAt: turnStartedAt.current,
        speechStartedAt,
        speechDurationMs,
        textLength: text.length,
        prevRatio: maxRatio.current,
      });
      turnStartedAt.current = progress.nextTurnStartedAt;
      maxRatio.current = progress.ratio;
      const next = Math.max(1, Math.ceil(progress.ratio * tokens.length));
      setShownTokens((prev) => Math.max(prev, next));
      if (progress.ratio >= 1) settled.current = true;
    };
    tick();
    const timer = window.setInterval(tick, 45);
    return () => window.clearInterval(timer);
  }, [active, phase, speechStartedAt, speechDurationMs, text.length, tokens.length]);

  const wasSpeaking = useRef(false);
  useEffect(() => {
    if (active && phase === "speaking") wasSpeaking.current = true;
    else if (wasSpeaking.current && phase !== "speaking") {
      settled.current = true;
      maxRatio.current = 1;
      setShownTokens(tokens.length);
    }
  }, [active, phase, tokens.length]);

  const visible = shownTokens >= tokens.length ? text : tokens.slice(0, shownTokens).join("");
  if (shownTokens < tokens.length) return <span className="orch-said">{visible}</span>;
  return <RichVibyText text={text} />;
}

/** Lightweight safe Markdown formatter for settled Viby prose (code blocks, inline code, bold, lists). */
const RichVibyText = memo(function RichVibyText({ text }: { text: string }) {
  const parts = text.split(/(```[\s\S]*?```)/g);
  const inline = (line: string, keyPrefix: string): ReactNode[] => {
    const out: ReactNode[] = [];
    const tokens = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
    tokens.forEach((tok, idx) => {
      if (tok.startsWith("`") && tok.endsWith("`") && tok.length >= 2) {
        out.push(<code key={`${keyPrefix}-c${idx}`}>{tok.slice(1, -1)}</code>);
      } else if (tok.startsWith("**") && tok.endsWith("**") && tok.length >= 4) {
        out.push(<strong key={`${keyPrefix}-b${idx}`}>{tok.slice(2, -2)}</strong>);
      } else if (tok) {
        out.push(tok);
      }
    });
    return out;
  };
  return (
    <div className="orch-said viby-rich-text">
      {parts.map((part, idx) => {
        if (part.startsWith("```") && part.endsWith("```") && part.length >= 6) {
          const code = part.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "");
          return (
            <pre key={`pre-${idx}`} className="mono selectable">
              {code}
            </pre>
          );
        }
        const blocks = part.split(/\n{2,}/).filter((b) => b.trim());
        return blocks.map((block, bIdx) => {
          const lines = block.split("\n");
          if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
            return (
              <ul key={`ul-${idx}-${bIdx}`}>
                {lines.map((l, lIdx) => (
                  <li key={`li-${lIdx}`}>{inline(l.replace(/^\s*[-*]\s+/, ""), `${idx}-${bIdx}-${lIdx}`)}</li>
                ))}
              </ul>
            );
          }
          return <p key={`p-${idx}-${bIdx}`}>{inline(block, `${idx}-${bIdx}`)}</p>;
        });
      })}
    </div>
  );
});
