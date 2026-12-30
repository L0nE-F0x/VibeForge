import {
  ArrowUpRight,
  BellRing,
  BookOpen,
  Bot,
  Check,
  CircleAlert,
  Clock,
  CornerDownLeft,
  Eye,
  FileDiff,
  FolderPlus,
  Globe,
  GitMerge,
  History,
  ListTodo,
  MessageSquare,
  MessagesSquare,
  Monitor,
  PanelRightOpen,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  Volume2,
} from "lucide-react";
import { createContext, memo, useContext, useEffect, useState } from "react";
import type { Engine, LiveSession, MaestroCopy, MaestroNote, OrchestratorCheck, OrchestratorStep, OrchestratorTurn, Workspace } from "../../../shared/api.js";
import { detectWaitingPrompt, isFreeWaitingPrompt, keySequenceFor } from "../../../shared/orchestrator.js";
import { extractLoopbackUrls, extractTerminalFileCandidates, isPreviewableFileKind, type ResolvedTerminalFile } from "../../../shared/terminal-links.js";
import { capitalized } from "../../../shared/text.js";
import { normalizeWatchSettings } from "../../../shared/watch.js";
import { call, useOrchestrator, useSettings } from "../../api.js";
import { VibySprite } from "../../components/Pixel.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Popover, TimeAgo } from "../../components/ui.js";
import { coreText } from "../../core-text.js";
import { forgetDraft, useDraftState } from "../../drafts.js";
import { useT } from "../../i18n/index.js";
import { VIEWS } from "../../rail.js";
import { isRoute, useAction, useNav } from "../../state.js";
import { useShownBranch, useShownText } from "../../privacy.js";
import { LeaveBar, otherStepKey, reminderTimes, shortBranch, watchStepText } from "./shared.js";

/** Pre-indexed O(1) lookup maps built once in ConversationStream so chips avoid per-item store hooks & linear scans. */
export interface OrchestratorLookups {
  enginesById: ReadonlyMap<string, Engine>;
  workspacesById: ReadonlyMap<string, Workspace>;
  liveByPtyId: ReadonlyMap<string, LiveSession>;
  copiesById: ReadonlyMap<string, MaestroCopy>;
  copiesByStepId: ReadonlyMap<string, MaestroCopy>;
}

export const EMPTY_ORCHESTRATOR_LOOKUPS: OrchestratorLookups = {
  enginesById: new Map(),
  workspacesById: new Map(),
  liveByPtyId: new Map(),
  copiesById: new Map(),
  copiesByStepId: new Map(),
};

export const OrchestratorLookupsContext = createContext<OrchestratorLookups>(EMPTY_ORCHESTRATOR_LOOKUPS);

function sessionLabelFromMap(session: LiveSession | undefined, workspacesById: ReadonlyMap<string, Workspace>): string {
  if (!session) return "";
  const name = session.program || session.title.split(" · ")[0] || session.title;
  const where = session.workspaceId ? workspacesById.get(session.workspaceId)?.name : undefined;
  return where ? `${name} · ${where}` : session.title;
}

export const TurnChips = memo(function TurnChips({ turn, lookups }: { turn: OrchestratorTurn; lookups?: OrchestratorLookups }) {
  const ctxLookups = useContext(OrchestratorLookupsContext);
  const resolved = lookups ?? ctxLookups;
  const checks = turn.checks ?? [];
  const steps = turn.plan === "waiting" || turn.plan === "cancelled" || turn.plan === "replaced" ? [] : (turn.steps ?? []).filter(
    // A command already has a chip with its output behind it.
    (step) => (step.state === "done" || step.state === "failed") && !(step.kind === "command" && checks.some((check) => check.id === step.id || check.id === `cmd-${step.id}`)),
  );
  if (!checks.length && !steps.length) return null;
  return (
    <div className="viby-chips">
      {checks.map((check) => (
        <CheckChip key={check.id} check={check} lookups={resolved} />
      ))}
      {steps.map((step) => (
        <StepChip key={step.id} step={step} lookups={resolved} />
      ))}
    </div>
  );
});

const CheckChip = memo(function CheckChip({ check, lookups }: { check: OrchestratorCheck; lookups: OrchestratorLookups }) {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const verifyFailed = (check.kind === "verify" || check.kind === "command") && /^(?:Exit [^0]|Timed out|failed|timeout|stopped)/i.test(check.summary);
  const label = t(
    check.kind === "lookup"
      ? "orch.chip.lookedUp"
      : check.kind === "verify"
        ? "orch.chip.verified"
        : check.kind === "web"
          ? "orch.chip.web"
          : check.kind === "command"
            ? "orch.chip.command"
            : "orch.chip.checked",
    { target: check.label },
  );
  const canOpenPty = Boolean(check.ptyId && lookups.liveByPtyId.has(check.ptyId));
  const copy = check.copyId ? lookups.copiesById.get(check.copyId) : undefined;
  const Icon = check.kind === "verify" ? (verifyFailed ? CircleAlert : ShieldCheck) : check.kind === "command" ? SquareTerminal : check.kind === "web" ? Globe : Search;

  return (
    <>
      <button
        type="button"
        className={`viby-chip${verifyFailed ? " failed" : ""}`}
        {...tipProps(check.summary ? `${label} · ${check.summary}` : label)}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        <Icon size={11} />
        <span className="truncate">{label}</span>
      </button>
      {check.kind === "command" && check.running && check.commandId && (
        <button type="button" className="viby-chip" onClick={() => void call("orchestrator.stopCommand", check.commandId!)}>
          <Square size={10} />
          <span>{t("orch.stopCommand")}</span>
        </button>
      )}
      {anchor && (
        <Popover anchor={anchor} wide onClose={() => setAnchor(null)}>
          <div className="viby-detail-popover">
            <div className="viby-detail-head">
              <strong className="truncate grow">{check.summary || label}</strong>
              {canOpenPty && (
                <Button
                  size="sm"
                  icon={SquareTerminal}
                  onClick={() => {
                    setAnchor(null);
                    leaveBar?.();
                    go({ view: "code", workspaceId: check.workspaceId ?? undefined, ptyId: check.ptyId ?? undefined });
                  }}
                >
                  {t("orch.open")}
                </Button>
              )}
              {copy && (
                <Button
                  size="sm"
                  icon={FileDiff}
                  onClick={() => {
                    setAnchor(null);
                    leaveBar?.();
                    go({ view: "orchestrator", copyId: copy.id });
                  }}
                >
                  {t("orch.review")}
                </Button>
              )}
            </div>
            {check.details && <pre className="viby-detail-pre mono selectable">{check.details}</pre>}
          </div>
        </Popover>
      )}
    </>
  );
});

const StepChip = memo(function StepChip({ step, lookups }: { step: OrchestratorStep; lookups: OrchestratorLookups }) {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const [undo] = useAction(async () => step.undo && call("undo.delete", step.undo), t("common.undoFailed"));
  const [replyAnchor, setReplyAnchor] = useState<HTMLElement | null>(null);
  // Streamer Mode: a branch is masked, and what was asked or answered has its secrets and home folders masked.
  const shownBranch = useShownBranch();
  const shownText = useShownText();
  const branchOf = (branch: string | undefined) => (branch ? shownBranch(shortBranch(branch)) : "");

  const engine = lookups.enginesById.get(step.engineId);
  const workspace = lookups.workspacesById.get(step.workspaceId);
  const targetSession = lookups.liveByPtyId.get(step.target);
  const openedSession = step.ptyId ? lookups.liveByPtyId.get(step.ptyId) : undefined;
  const copy = step.kind === "start" ? ((step.copyId ? lookups.copiesById.get(step.copyId) : undefined) ?? lookups.copiesByStepId.get(step.id)) : undefined;
  const targetCopy = step.kind === "apply" || step.kind === "discard" ? lookups.copiesById.get(step.target) : undefined;

  if (step.state === "failed") {
    const label = step.name || branchOf(step.branch) || workspace?.name || shownText(step.asked) || step.kind;
    const errorText = step.error ? shownText(coreText(step.error)) : "";
    const watchPlannerFailed = step.kind === "watch" && /keep watch with that CLI/i.test(step.error ?? "");
    return (
      <>
        <div className="viby-chip failed step-error selectable" {...tipProps(errorText || undefined)}>
          <CircleAlert size={11} />
          <span className="viby-chip-error">
            {label}
            {errorText ? ` · ${errorText}` : ""}
          </span>
        </div>
        {watchPlannerFailed && <WatchSwitchChips />}
      </>
    );
  }

  if (step.kind === "start") {
    const who = engine?.label ?? step.engineId;
    const where = step.branch ? branchOf(step.branch) : (workspace?.name ?? shownText(step.asked));
    return (
      <>
        <button
          type="button"
          className="viby-chip action"
          disabled={!openedSession && !step.openedWorkspaceId}
          onClick={() => {
            leaveBar?.();
            go({ view: "code", workspaceId: step.openedWorkspaceId ?? undefined, ptyId: openedSession ? (step.ptyId ?? undefined) : undefined });
          }}
        >
          <ArrowUpRight size={12} />
          <span className="truncate">{[who, where].filter(Boolean).join(" · ")}</span>
        </button>
        {copy && (
          <button
            type="button"
            className="viby-chip"
            onClick={() => {
              leaveBar?.();
              go({ view: "orchestrator", copyId: copy.id });
            }}
          >
            <FileDiff size={11} />
            <span>{t("orch.review")}</span>
          </button>
        )}
        {!copy && step.outcome && (
          <span className="viby-chip settled">
            <Check size={11} />
            <span>
              {step.outcome === "applied"
                ? t("orch.chip.applied", { target: branchOf(step.branch) || workspace?.name || "" })
                : t("orch.chip.discarded", { target: branchOf(step.branch) || workspace?.name || "" })}
            </span>
          </span>
        )}
      </>
    );
  }

  if (step.kind === "workspace") {
    if (step.action === "remove") {
      return (
        <span className="viby-chip settled">
          <Trash2 size={11} />
          <span className="truncate">{shownText(step.result ? coreText(step.result) : step.asked)}</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        className="viby-chip action"
        disabled={!step.openedWorkspaceId}
        onClick={() => {
          if (!step.openedWorkspaceId) return;
          leaveBar?.();
          go({ view: "code", workspaceId: step.openedWorkspaceId });
        }}
      >
        <FolderPlus size={11} />
        <span className="truncate">{step.name || shownText(step.asked)}</span>
      </button>
    );
  }

  if (step.kind === "tell" || step.kind === "key" || step.kind === "shell" || step.kind === "adopt") {
    const ptyId = step.kind === "shell" || step.kind === "adopt" ? step.ptyId : step.target;
    const session = ptyId ? lookups.liveByPtyId.get(ptyId) : undefined;
    const wsId = step.kind === "shell" || step.kind === "adopt" ? step.openedWorkspaceId ?? step.workspaceId : session?.workspaceId;
    const label =
      step.kind === "tell"
        ? t("orch.chip.told", { target: sessionLabelFromMap(targetSession, lookups.workspacesById) || step.asked })
        : step.kind === "key"
          ? step.result || sessionLabelFromMap(targetSession, lookups.workspacesById) || step.asked
          : step.kind === "adopt"
            ? step.result || step.asked || t("orch.adopt")
            : workspace?.name || step.asked || t("orch.shell");
    const Icon = step.kind === "tell" ? MessageSquare : step.kind === "key" ? CornerDownLeft : SquareTerminal;
    return (
      <button
        type="button"
        className="viby-chip action"
        disabled={!session && !wsId}
        onClick={() => {
          leaveBar?.();
          go({ view: "code", workspaceId: wsId ?? undefined, ptyId: session ? (ptyId ?? undefined) : undefined });
        }}
      >
        <Icon size={11} />
        <span className="truncate">{label}</span>
      </button>
    );
  }

  if (step.kind === "read") {
    const label = sessionLabelFromMap(targetSession, lookups.workspacesById) || step.asked || t("orch.read");
    return (
      <>
        <button type="button" className="viby-chip" onClick={(event) => setReplyAnchor(replyAnchor ? null : event.currentTarget)}>
          <Volume2 size={11} />
          <span className="truncate">{label}</span>
        </button>
        {replyAnchor && (
          <Popover anchor={replyAnchor} wide onClose={() => setReplyAnchor(null)}>
            <div className="viby-detail-popover">
              <div className="viby-detail-head">
                <strong className="truncate grow">{label}</strong>
                {targetSession && (
                  <Button
                    size="sm"
                    icon={SquareTerminal}
                    onClick={() => {
                      setReplyAnchor(null);
                      leaveBar?.();
                      go({ view: "code", workspaceId: targetSession.workspaceId ?? undefined, ptyId: targetSession.ptyId });
                    }}
                  >
                    {t("orch.open")}
                  </Button>
                )}
              </div>
              {step.reply && <pre className="viby-detail-pre mono selectable">{shownText(step.reply)}</pre>}
            </div>
          </Popover>
        )}
      </>
    );
  }

  if (step.kind === "show") {
    const shownView = step.view || "";
    const viewLabel = shownView ? t(VIEWS.find((item) => item.view === shownView)?.label ?? "rail.settings") : "";
    const label = step.route ? step.asked || viewLabel : sessionLabelFromMap(targetSession, lookups.workspacesById) || viewLabel || workspace?.name || step.asked;
    return (
      <button
        type="button"
        className="viby-chip action"
        onClick={() => {
          leaveBar?.();
          if (targetSession) go({ view: "code", workspaceId: targetSession.workspaceId ?? undefined, ptyId: targetSession.ptyId });
          else if (step.route && isRoute(step.route)) go(step.route);
          else if (shownView) go({ view: shownView as Parameters<typeof go>[0]["view"] });
          else if (step.workspaceId) go({ view: "code", workspaceId: step.workspaceId });
        }}
      >
        <ArrowUpRight size={12} />
        <span className="truncate">{label}</span>
      </button>
    );
  }

  if (step.kind === "agent" || step.kind === "skill" || step.kind === "task" || step.kind === "routine" || step.kind === "chat") {
    // Discarding a task's copy is undone the same way as a delete.
    const isDelete = step.action === "delete" || (step.kind === "task" && step.action === "discard");
    if (isDelete) {
      return (
        <>
          <span className="viby-chip settled">
            <Trash2 size={11} />
            <span className="truncate">{shownText(step.result ? coreText(step.result) : step.asked)}</span>
          </span>
          {step.undo && (
            <button type="button" className="viby-chip" onClick={() => void undo()}>
              <RotateCcw size={11} />
              <span>{t("common.undo")}</span>
            </button>
          )}
        </>
      );
    }
    const Icon =
      step.kind === "agent"
        ? Bot
        : step.kind === "skill"
          ? Sparkles
          : step.kind === "task"
            ? ListTodo
            : step.kind === "chat"
              ? MessagesSquare
              : Clock;
    const label = step.name || step.asked || step.prompt;
    return (
      <button
        type="button"
        className="viby-chip action"
        onClick={() => {
          leaveBar?.();
          if (step.kind === "agent") go({ view: "agents", ...(step.target ? { agentId: step.target } : {}) });
          else if (step.kind === "skill") go({ view: "skills", ...(step.target ? { skillId: step.target } : {}) });
          else if (step.kind === "task") go({ view: "tasks", ...(step.target ? { taskId: step.target } : {}) });
          else if (step.kind === "chat") {
            if (step.agentId) go({ view: "agents", agentId: step.agentId, tab: "chats", ...(step.target ? { chatId: step.target } : {}) });
            else go({ view: "chat", ...(step.target ? { chatId: step.target } : {}) });
          } else go({ view: "routines", ...(step.target ? { routineId: step.target } : {}) });
        }}
      >
        <Icon size={11} />
        <span className="truncate">{label}</span>
      </button>
    );
  }

  if (step.kind === "run") {
    const label = shownText(step.result ? coreText(step.result) : step.asked || t("orch.run"));
    return (
      <button
        type="button"
        className="viby-chip action"
        onClick={() => {
          leaveBar?.();
          const runId = step.runId || (step.action !== "tidy" && step.action !== "mark-all-reviewed" ? step.target : "");
          go({ view: "runs", ...(runId ? { runId } : {}) });
        }}
      >
        <History size={11} />
        <span className="truncate">{label}</span>
      </button>
    );
  }

  if (step.kind === "apply") {
    const target = (targetCopy?.name ? shownBranch(targetCopy.name) : "") || shownText(step.asked);
    return (
      <span className="viby-chip settled" {...tipProps(step.result ? coreText(step.result) : undefined)}>
        <GitMerge size={11} />
        <span className="truncate">{t("orch.chip.applied", { target })}</span>
      </span>
    );
  }

  if (step.kind === "discard") {
    const target = (targetCopy?.name ? shownBranch(targetCopy.name) : "") || shownText(step.asked);
    const canUndo = Boolean(step.undo && !lookups.copiesById.has(step.target));
    return (
      <>
        <span className="viby-chip settled">
          <Trash2 size={11} />
          <span className="truncate">{t("orch.chip.discarded", { target })}</span>
        </span>
        {canUndo && (
          <button type="button" className="viby-chip" onClick={() => void undo()}>
            <RotateCcw size={11} />
            <span>{t("common.undo")}</span>
          </button>
        )}
      </>
    );
  }

  if (step.kind === "verify") {
    const label = shownText(step.result ? coreText(step.result) : step.asked || step.prompt);
    return (
      <button
        type="button"
        className="viby-chip action"
        disabled={!step.workspaceId}
        onClick={() => {
          if (!step.workspaceId) return;
          leaveBar?.();
          go({ view: "code", workspaceId: step.workspaceId });
        }}
      >
        <ShieldCheck size={11} />
        <span className="truncate">{label}</span>
      </button>
    );
  }

  if (step.kind === "memory") {
    return (
      <>
        <span className="viby-chip settled">
          <BookOpen size={11} />
          <span className="truncate">{shownText(step.result ? coreText(step.result) : step.asked || t("orch.memoryTitle"))}</span>
        </span>
        {step.undo && (
          <button type="button" className="viby-chip" onClick={() => void undo()}>
            <RotateCcw size={11} />
            <span>{t("common.undo")}</span>
          </button>
        )}
      </>
    );
  }

  if (step.kind === "reminder") {
    const gone = step.action === "done" || step.action === "delete";
    const times = gone ? "" : reminderTimes(step, t.language, (list) => t("reminder.alsoBefore", { times: list }));
    return (
      <>
        <span className="viby-chip settled reminder-chip">
          <BellRing size={11} />
          <span className="truncate">{[gone ? t(otherStepKey(step)) : "", gone ? step.prompt || step.asked : capitalized(step.prompt || step.asked || "", t.language), times].filter(Boolean).join(" · ")}</span>
        </span>
        {step.undo && (
          <button type="button" className="viby-chip" onClick={() => void undo()}>
            <RotateCcw size={11} />
            <span>{t("common.undo")}</span>
          </button>
        )}
      </>
    );
  }

  if (step.kind === "watch") {
    const detail = watchStepText(step, t) || (step.result ? shownText(coreText(step.result)) : "");
    return (
      <span className="viby-chip settled">
        <Eye size={11} />
        <span className="truncate">{[t(otherStepKey(step)), detail].filter(Boolean).join(" · ")}</span>
      </span>
    );
  }

  if (step.kind === "talk") {
    return (
      <span className="viby-chip settled">
        <MessagesSquare size={11} />
        <span className="truncate">{shownText(step.result ? coreText(step.result) : step.asked || t(otherStepKey(step)))}</span>
      </span>
    );
  }

  if (step.kind === "computer") {
    return (
      <span className="viby-chip settled">
        <Monitor size={11} />
        <span className="truncate">{shownText(step.result ? coreText(step.result) : step.asked || t("orch.computer"))}</span>
      </span>
    );
  }

  if (step.kind === "stop") {
    return (
      <span className="viby-chip settled">
        <Square size={10} />
        <span className="truncate">{t("orch.chip.stopped", { target: step.asked || t("orch.gone") })}</span>
      </span>
    );
  }

  return (
    <span className="viby-chip settled">
      <Check size={11} />
      <span className="truncate">{shownText(step.result ? coreText(step.result) : step.asked || step.prompt)}</span>
    </span>
  );
});

/** Actionable one-click Watch planner switcher shown next to a failed watch step when the current CLI can't keep watch. */
function WatchSwitchChips() {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const watchStatus = useOrchestrator().data?.watchStatus;
  const settings = useSettings().data;
  const [switchEngine, busy] = useAction(async (engine: string) => {
    if (!settings) return;
    const current = normalizeWatchSettings(settings.orchestrator.watch);
    await call("settings.save", { orchestrator: { ...settings.orchestrator, watch: { ...current, engine, model: "", effort: "" } } });
  }, t("settings.saveFailed"));
  if (!watchStatus || watchStatus.ready) return null;
  return (
    <>
      {watchStatus.eligible.map((opt) => (
        <button key={opt.id} type="button" className="viby-chip action" disabled={busy} onClick={() => void switchEngine(opt.id)}>
          <Eye size={11} />
          <span>{t("watch.ui.useForWatch", { engine: opt.label })}</span>
        </button>
      ))}
      <button
        type="button"
        className="viby-chip"
        onClick={() => {
          leaveBar?.();
          go({ view: "settings", section: "orchestrator" });
        }}
      >
        <ArrowUpRight size={11} />
        <span>{t("orch.openSettings")}</span>
      </button>
    </>
  );
}

/** What a CLI wrote to Viby. A question is answered here for as long as it is open, each on its own card. */
function CrewMessage({ note, autoSwitch }: { note: MaestroNote; autoSwitch?: boolean }) {
  const t = useT();
  const shownText = useShownText();
  const { crew, answer, question } = note;
  const open = Boolean(crew?.pending);
  const draftKey = `viby-question:${question}`;
  const draft = crew?.draft ?? "";
  // What the person types is kept until the question is closed. A draft only fills a box they left alone.
  const [text, setText, discard] = useDraftState(open ? draftKey : null, draft);
  const typed = Boolean(text.trim()) && text !== draft;
  useEffect(() => {
    if (question && !open) forgetDraft(draftKey);
  }, [question, open, draftKey]);
  const [rejected, setRejected] = useState(false);
  const [respond, busy] = useAction(async (action: "send" | "dismiss" | "auto" | "pause" | "draft") => {
    if (!crew) return;
    // The box was emptied, or never touched: it follows Viby's drafts again.
    if (action === "draft") discard();
    const ok = await call("orchestrator.crew", crew.id, action, action === "send" ? text : undefined);
    setRejected(action === "send" && !ok);
  }, t("orch.failed"));
  return (
    <div className="orch-crew vstack" data-question={question} {...(open && { role: "group", "aria-label": shownText(note.reply ?? "") })}>
      <span dir="auto">{shownText(note.reply ?? "")}</span>
      {answer && <span className="crew-answer" dir="auto">{t(answer.by === "viby" ? "orch.crew.advice" : "orch.crew.person")} · {shownText(answer.text)}</span>}
      {answer?.lost && <span className="orch-warn">{t(answer.lost === "unsure" ? "orch.crew.unsure" : "orch.crew.unsent")}</span>}
      {!answer && !open && note.kind === "question" && <span className="faint">{t("orch.crew.closed")}</span>}
      {crew?.pending && (
        <>
          {crew.passed && (
            <div className="crew-passed vstack">
              <span className="crew-hint">{t("orch.crew.passed")}</span>
              <span dir="auto">{shownText(crew.passed)}</span>
            </div>
          )}
          <input
            className="input" aria-label={t("orch.crew.reply")} placeholder={t("orch.crew.reply")} maxLength={1200}
            value={text} onChange={event => { setText(event.target.value); setRejected(false); }}
            onKeyDown={event => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && !busy && text.trim()) void respond("send");
            }}
          />
          {rejected && <span className="orch-warn">{t("orch.crew.rejected")}</span>}
          <div className="viby-chips">
            <button type="button" className="viby-chip action" disabled={busy || !text.trim()} onClick={() => void respond("send")}>
              <CornerDownLeft size={12} />{t("common.send")}
            </button>
            {crew.canDraft && <button type="button" className="viby-chip" disabled={busy || crew.drafting || typed} {...tipProps(t("orch.crew.scope"))} onClick={() => void respond("draft")}>
              <Sparkles size={12} />{t(crew.drafting ? "orch.crew.drafting" : "orch.crew.draft")}
            </button>}
            <button type="button" className="viby-chip" disabled={busy} {...tipProps(t("orch.crew.dismissTip"))} onClick={() => void respond("dismiss")}>{t("orch.crew.dismiss")}</button>
          </div>
          {!crew.canDraft && <span className="faint crew-hint">{crew.away ? t("orch.crew.away", { engine: note.engine }) : t("orch.crew.manual")}</span>}
          {crew.canDraft && crew.failed && <span className="orch-warn">{t("orch.crew.failed")}</span>}
          {crew.limited && <span className="faint crew-hint">{t("orch.crew.limited", { count: crew.limited })}</span>}
          {crew.alone && !crew.drafting && <span className="faint crew-hint">{t("watch.ui.card")}</span>}
        </>
      )}
      {autoSwitch && crew && (crew.canDraft || crew.auto) && (
        <div className="viby-chips">
          <button type="button" className="viby-chip" disabled={busy || (!crew.auto && typed)}
            aria-pressed={crew.auto} onClick={() => void respond(crew.auto ? "pause" : "auto")}>
            {crew.auto ? <Square size={11} /> : <MessagesSquare size={12} />}
            {t(crew.auto ? "orch.crew.pause" : "orch.crew.auto")}
          </button>
          <span className="faint crew-hint">{t("orch.crew.scope")} {crew.review && t("orch.crew.review")}</span>
        </div>
      )}
    </div>
  );
}

/** Proactive CLI note turn rendered under Viby's avatar. `autoSwitch`: this card has its CLI's auto-reply switch. */
export const NoteTurnView = memo(function NoteTurnView({ note, at, autoSwitch, lookups }: { note: MaestroNote; at?: string; autoSwitch?: boolean; lookups?: OrchestratorLookups }) {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const ctxLookups = useContext(OrchestratorLookupsContext);
  const resolved = lookups ?? ctxLookups;
  const [replyAnchor, setReplyAnchor] = useState<HTMLElement | null>(null);
  const shownText = useShownText();
  const [approved, setApproved] = useState(false);
  const [approveTrust, approving] = useAction(async () => {
    const { plain } = await call("pty.snapshot", note.ptyId);
    const screen = plain.trimEnd();
    // Answered in its terminal meanwhile: Enter would send whatever is typed there now.
    const action = isFreeWaitingPrompt(detectWaitingPrompt(screen) ?? undefined) ? keySequenceFor("trust", screen) : null;
    if (action) await call("pty.write", note.ptyId, action.data);
    setApproved(true);
  }, t("orch.failed"));
  const running = resolved.liveByPtyId.has(note.ptyId);
  const copy = note.copyId ? resolved.copiesById.get(note.copyId) : undefined;
  const report = note.kind === "status" || note.kind === "question";
  const fullText = note.fullReply ?? note.reply ?? "";
  const localUrls = extractLoopbackUrls(note.reply ?? "");
  const workspacePath = note.workspaceId ? resolved.workspacesById.get(note.workspaceId)?.path : undefined;
  const noteFileText = `${note.reply ?? ""}\n${note.summary ?? ""}`.trim();
  const [noteFiles, setNoteFiles] = useState<ResolvedTerminalFile[]>([]);
  useEffect(() => {
    if (!workspacePath || !noteFileText) {
      setNoteFiles([]);
      return;
    }
    const rawTokens = [...new Set(noteFileText.split(/\r?\n/).flatMap((line) => extractTerminalFileCandidates(line).map((c) => c.rawPath)))].slice(0, 8);
    if (!rawTokens.length) {
      setNoteFiles([]);
      return;
    }
    let alive = true;
    void call("files.resolveLinks", rawTokens, workspacePath)
      .then((list) => {
        if (!alive) return;
        setNoteFiles(list.filter((item) => !item.blocked && item.kind !== "dir" && isPreviewableFileKind(item.kind)).slice(0, 3));
      })
      .catch(() => {
        if (alive) setNoteFiles([]);
      });
    return () => {
      alive = false;
    };
  }, [workspacePath, noteFileText]);
  const freeTrust = note.kind === "waiting" && running && !approved && isFreeWaitingPrompt(note.reply ?? undefined);

  return (
    <div className="orch-turn from-vibeforge orch-note">
      <span className="viby-avatar">
        <VibySprite mood="idle" size={22} animated={false} />
      </span>
      <div className="vstack grow" style={{ gap: 6, minWidth: 0 }}>
        <span className="orch-said">
          {t(note.kind === "status" ? "orch.crew.status" : note.kind === "question" ? "orch.crew.question" : note.kind === "finished" ? "orch.note.finished" : note.kind === "waiting" ? "orch.note.waiting" : "orch.note.ended", {
            engine: note.engine,
            workspace: note.workspace,
          })}
          {note.background ? <span className="faint"> · {t.count("doing.background", note.background)}</span> : null}
          {note.changes && <span className="faint"> · {coreText(note.changes)}</span>}
          {at && <span className="faint"> ·&nbsp;<TimeAgo iso={at} /></span>}
        </span>
        {report && <CrewMessage note={note} autoSwitch={autoSwitch} />}
        {!report && note.kind === "finished" && note.summary && (
          <p className="orch-said" dir="auto" style={{ margin: 0 }}>{shownText(note.summary)}</p>
        )}
        {(running || copy || localUrls.length > 0 || noteFiles.length > 0 || (!report && fullText)) && (
          <div className="viby-chips">
            {freeTrust && (
              <button type="button" className="viby-chip action" disabled={approving} onClick={() => void approveTrust()}>
                <Check size={11} />
                <span>{t("orch.approveTrust")}</span>
              </button>
            )}
            {noteFiles.map((file) => {
              const fileName = file.path.split("/").pop() || file.path;
              return (
                <button
                  key={file.path}
                  type="button"
                  className="viby-chip action"
                  onClick={() => {
                    leaveBar?.();
                    window.dispatchEvent(
                      new CustomEvent("vibeforge:open-viewer", {
                        detail: { workspaceId: note.workspaceId, path: file.path, line: file.line },
                      }),
                    );
                    go({ view: "code", workspaceId: note.workspaceId ?? undefined });
                  }}
                >
                  <Eye size={11} />
                  <span>{t("orch.openInViewer", { name: fileName })}</span>
                </button>
              );
            })}
            {localUrls.length > 0 && note.workspaceId && (
              <button
                type="button"
                className="viby-chip action"
                onClick={() => {
                  const url = localUrls[0];
                  leaveBar?.();
                  window.dispatchEvent(new CustomEvent("vibeforge:open-side-browser", { detail: { workspaceId: note.workspaceId, url } }));
                  go({ view: "code", workspaceId: note.workspaceId ?? undefined });
                }}
              >
                <PanelRightOpen size={11} />
                <span>{t("orch.openInSideBrowser")}</span>
              </button>
            )}
            {localUrls.length > 0 && (
              <button
                type="button"
                className="viby-chip action"
                onClick={() => {
                  const url = localUrls[0];
                  leaveBar?.();
                  void call("browser.openUrl", url, { activate: true }).catch(() => undefined);
                  go({ view: "browser" });
                }}
              >
                <Globe size={11} />
                <span>{t("orch.openInBrowser")}</span>
              </button>
            )}
            {running && (
              <button
                type="button"
                className="viby-chip action"
                onClick={() => {
                  leaveBar?.();
                  go({ view: "code", workspaceId: note.workspaceId ?? undefined, ptyId: note.ptyId });
                }}
              >
                <ArrowUpRight size={12} />
                <span>{t("orch.open")}</span>
              </button>
            )}
            {copy && (
              <button
                type="button"
                className="viby-chip"
                onClick={() => {
                  leaveBar?.();
                  go({ view: "orchestrator", copyId: copy.id });
                }}
              >
                <FileDiff size={11} />
                <span>{t("orch.review")}</span>
              </button>
            )}
            {!report && fullText && (
              <button type="button" className="viby-chip" onClick={(event) => setReplyAnchor(replyAnchor ? null : event.currentTarget)}>
                <MessageSquare size={11} />
                <span className="truncate" style={{ maxWidth: 240 }}>
                  {note.summary ? t("orch.fullReply") : shownText(fullText)}
                </span>
              </button>
            )}
          </div>
        )}
        {replyAnchor && fullText && (
          <Popover anchor={replyAnchor} wide onClose={() => setReplyAnchor(null)}>
            <div className="viby-detail-popover">
              <pre className="viby-detail-pre mono selectable">{shownText(fullText)}</pre>
            </div>
          </Popover>
        )}
      </div>
    </div>
  );
});
