import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCheck,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  FileDiff,
  FileText,
  FolderOpen,
  Forward,
  GitBranch,
  GitCompare,
  Info,
  ListRestart,
  LayoutList,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Square,
  TerminalSquare,
  Trash2,
  Undo2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CopyReview, RunRestoreAvailability, RunRestorePreview, RunRestoreUndoResult, RunView, TaskView, Topic } from "../../shared/api.js";
import { formatAgyOrchestratorSummary } from "../../shared/launch-options.js";
import { LOCAL_ENGINE_ID, shortLocalModel } from "../../shared/local.js";
import { duration } from "../../shared/text.js";
import { call, useAgents, useAppInfo, useEngines, useNow, useQuery, useTasks, useWorkspaces } from "../api.js";
import { applyToast } from "../apply-note.js";
import { routeForRun, useAction, useDeleted, useNav, useToast } from "../state.js";
import { setPtyInView } from "../attention.js";
import { usePlace } from "../remember.js";
import { WaitingChip } from "./TalkMenu.js";
import { LiveTerminal, ReplayTerminal, type TerminalHandle } from "./Terminal.js";
import { useNarrowStage } from "./SidePanel.js";
import { CopyApplyButton } from "./CopyApply.js";
import { DiffReview } from "./DiffReviewLazy.js";
import { useCopyPick } from "../copy-pick.js";
import { Button, Chip, Empty, MenuButton, Modal, Notice, Skeleton, StatusChip, Tabs, TimeAgo } from "./ui.js";
import { Rich } from "../i18n/Rich.js";
import { useT, type Key, type Translator } from "../i18n/index.js";
import { coreText } from "../core-text.js";
import { maskSecrets, usePrivacy, useShownBranch, useShownPath, useShownText } from "../privacy.js";
import { changesFor } from "../changes-text.js";
import { shortcutKeys } from "../shortcuts.js";
import { tipProps } from "./Tooltip.js";
import { leafFolder } from "../workspace-view.js";

import { DiffView, ORIGIN_KEY } from "./run-shared.js";

export { DiffView, ORIGIN_KEY };

type Tab = "overview" | "session" | "changes" | "prompt" | "transcript" | "details";
const TABS: readonly Tab[] = ["overview", "session", "changes", "prompt", "transcript", "details"];
const isTab = (value: unknown): value is Tab => TABS.includes(value as Tab);

/** How long a run took, or has taken so far. Only a running one ticks, and only this text re-renders. */
function Elapsed({ start, end }: { start: string; end: string | null }) {
  return end ? <>{duration(start, end)}</> : <Ticking start={start} />;
}

function Ticking({ start }: { start: string }) {
  const now = useNow(1000);
  return <>{duration(start, null, now)}</>;
}

/**
 * While the CLI is still open, its transcript isn't written yet: what the terminal shows now, as
 * text, read when the tab opens and again on Refresh.
 */
function TranscriptSoFar({ ptyId }: { ptyId: string }) {
  const t = useT();
  const [text, setText] = useState<string | null>(null);
  const [read, reading] = useAction(async () => setText((await call("pty.snapshot", ptyId)).plain), t("first.run.soFarFailed"));
  useEffect(() => {
    void read();
  }, [read]);
  return (
    <>
      <Notice icon={Info}>{t("first.run.soFar")}</Notice>
      <div className="hstack">
        <Button size="sm" icon={RefreshCw} busy={reading} onClick={() => void read()}>
          {t("common.refresh")}
        </Button>
      </div>
      {text !== null && <pre className="pre">{text.trim() ? text : t("first.run.soFarEmpty")}</pre>}
    </>
  );
}

function diffCaption(run: RunView, saved: boolean, shown: "saved" | "now" | null, t: Translator): string {
  const sha = run.gitStart?.slice(0, 8);
  if (shown === "now" || run.status === "running" || !saved) return sha ? t("run.diffNowSha", { sha }) : t("run.diffNow");
  return sha ? t("run.diffSavedSha", { sha }) : t("run.diffSaved");
}

function ChangesTab({
  run,
  snapshot,
  patchSaved,
  onContinueWithNotes,
}: {
  run: RunView;
  snapshot: string;
  patchSaved: boolean;
  onContinueWithNotes?: ((formattedNotes: string) => Promise<void>) | null;
}) {
  const { push } = useToast();
  const tasks = useTasks().data ?? [];
  const task = run.taskId ? tasks.find((item) => item.id === run.taskId) : undefined;
  // The last run of a task in its own copy shows the copy itself, as the task's page does: the
  // files Apply would bring in, renames paired the same way, from every run in it.
  const copy = task?.copy;
  if (task && copy && task.copyOwned && run.id === task.lastRun?.id && !task.lastRun?.live && run.status !== "running") {
    return <CopyChanges run={run} task={task} copy={copy} onContinueWithNotes={onContinueWithNotes} />;
  }
  return <RunChanges run={run} snapshot={snapshot} patchSaved={patchSaved} push={push} onContinueWithNotes={onContinueWithNotes} />;
}

function RunChanges({
  run,
  snapshot,
  patchSaved,
  push,
  onContinueWithNotes,
}: {
  run: RunView;
  snapshot: string;
  patchSaved: boolean;
  push: ReturnType<typeof useToast>["push"];
  onContinueWithNotes?: ((formattedNotes: string) => Promise<void>) | null;
}) {
  const t = useT();
  const shownPath = useShownPath();
  const shownText = useShownText();
  const [diff, setDiff] = useState<{ text: string; source: "saved" | "now" } | null>(null);
  const [load, loading] = useAction(async (source: "saved" | "now") => {
    setDiff({ text: await call("runs.diff", run.id, source), source });
  }, t("run.diffFailed"));
  const notRepo = snapshot.startsWith("not a git repo");
  const saved = run.status !== "running" && patchSaved;
  // What a finished run changed is the point of reviewing it: its saved diff opens with the tab.
  useEffect(() => {
    setDiff(null);
    if (saved && !notRepo) void load("saved");
  }, [run.id, saved, notRepo, load]);

  return (
    <div className="page-body vstack" style={{ gap: 14 }}>
      {run.status === "running" && <Notice icon={Info}>{t("run.diffLater")}</Notice>}
      {notRepo ? (
        <Notice>{t("run.notRepo", { path: shownPath(run.cwd) })}</Notice>
      ) : !snapshot && run.status !== "running" && !saved ? (
        <Notice>{t("run.noSnapshot")}</Notice>
      ) : null}
      {!notRepo && (
        <div className="vstack">
          <div className="hstack wrap">
            {(!saved || diff?.source === "now") && (
              <Button icon={GitCompare} busy={loading} onClick={() => void load(saved ? "saved" : "now")}>
                {saved ? t("run.showSaved") : diff === null ? t("run.showFull") : t("run.refreshDiff")}
              </Button>
            )}
            {saved && diff?.source !== "now" && (
              <Button variant="ghost" icon={GitCompare} busy={loading} onClick={() => void load("now")}>
                {t("run.diffFolderNow")}
              </Button>
            )}
            {diff && (
              <Button size="sm" variant="ghost" icon={Copy} onClick={() => void navigator.clipboard.writeText(diff.text).then(() => push("success", t("run.diffCopied")))}>
                {t("common.copy")}
              </Button>
            )}
            <span className="faint">{diffCaption(run, saved, diff?.source ?? null, t)}</span>
          </div>
          {diff !== null && (
            <DiffReview
              text={diff.text}
              reviewKey={run.id}
              workspaceId={run.workspaceId}
              folder={run.cwd}
              preferredPtyId={run.live ? run.ptyId : null}
              onContinueWithNotes={onContinueWithNotes}
            />
          )}
          {snapshot && (diff === null || !diff.text.trim()) && <pre className="pre">{shownText(snapshot.trim())}</pre>}
        </div>
      )}
    </div>
  );
}

function CopyChanges({
  run,
  task,
  copy,
  onContinueWithNotes,
}: {
  run: RunView;
  task: TaskView;
  copy: NonNullable<TaskView["copy"]>;
  onContinueWithNotes?: ((formattedNotes: string) => Promise<void>) | null;
}) {
  const t = useT();
  const { push } = useToast();
  const deleted = useDeleted();
  const home = useAppInfo().data?.home ?? "";
  const { active: hidden } = usePrivacy();
  const shownPath = useShownPath();
  const shownBranch = useShownBranch();
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const workspaceName = workspaces.find((item) => item.id === task.workspaceId)?.name ?? shownPath(copy.repo);
  const [review, setReview] = useState<CopyReview | null>(null);
  const [load, loading] = useAction(async () => setReview(await call("tasks.copyDiff", task.id)), t("run.diffFailed"));
  useEffect(() => {
    setReview(null);
    void load();
  }, [task.id, copy.path, run.id, load]);
  const pick = useCopyPick(review?.files);
  const [applyCopy, applying] = useAction(async () => {
    const result = await call("tasks.applyCopy", task.id, pick.skip);
    const toast = applyToast(t, result, workspaceName, home, hidden);
    push(toast.tone, toast.title, toast.body);
    if (result.stayed || result.conflicts.length || result.left) void load();
  }, t("tasks.applyFailed"));
  const [discardCopy, discarding] = useAction(async () => {
    const result = await call("tasks.discardCopy", task.id);
    deleted(t("tasks.copyDiscarded", { title: task.title }), result);
  }, t("tasks.discardFailed"));

  return (
    <div className="page-body vstack" style={{ gap: 14 }}>
      <div className="vstack">
        <div className="hstack wrap">
          <Button icon={GitCompare} busy={loading} onClick={() => void load()}>
            {t("run.refreshDiff")}
          </Button>
          {review && (
            <Button size="sm" variant="ghost" icon={Copy} onClick={() => void navigator.clipboard.writeText(review.patch).then(() => push("success", t("run.diffCopied")))}>
              {t("common.copy")}
            </Button>
          )}
          <span className="faint">{t("run.diffCopy")}</span>
        </div>
        <Notice tone="accent" icon={GitBranch}>
          <div className="hstack wrap" data-viby-off-limits>
            <span className="grow">
              <Rich text={t("tasks.copyNote", { branch: shownBranch(copy.branch), workspace: workspaceName })} />
            </span>
            <CopyApplyButton pick={pick} workspace={workspaceName} tip={t("tasks.applyTip")} busy={applying} onApply={() => void applyCopy()} />
            <Button size="sm" variant="ghost" icon={Trash2} busy={discarding} onClick={() => void discardCopy()}>
              {t("tasks.discardCopy")}
            </Button>
          </div>
        </Notice>
        {review !== null && (
          <DiffReview
            text={review.patch}
            reviewKey={`task:${task.id}`}
            workspaceId={run.workspaceId}
            folder={copy.path}
            selection={pick.selection}
            onContinueWithNotes={onContinueWithNotes}
          />
        )}
      </div>
    </div>
  );
}

function restoreNote(restore: RunRestoreAvailability, t: Translator): string | undefined {
  if (restore === "running") return t("runs.restoreWhileRunning");
  if (restore === "missing") return t("runs.restoreMissing");
  if (restore === "too-much") return t("runs.restoreTooMuch");
  if (restore === "no-changes") return t("runs.restoreNoChanges");
  if (restore === "not-repo") return t("runs.restoreNotRepo");
  if (restore === "folder-gone") return t("runs.restoreFolderGone");
  return undefined;
}

function summarizeFiles(files: string[]): string {
  const shown = files.slice(0, 6).join(", ");
  return files.length > 6 ? `${shown}, …` : shown;
}

const LEFT_ALONE_BODY = {
  changed: "runs.restoredLeftChanged",
  oversized: "runs.restoredLeftOversized",
  submodule: "runs.restoredLeftSubmodule",
  filtered: "runs.restoredLeftFiltered",
} as const;

const LEFT_ALONE_LABEL = {
  changed: "runs.restoreReasonChanged",
  oversized: "runs.restoreReasonOversized",
  submodule: "runs.restoreReasonSubmodule",
  filtered: "runs.restoreReasonFiltered",
} as const;

function leftAloneBody(leftAlone: RunRestorePreview["leftAlone"], t: Translator): string | undefined {
  const parts: string[] = [];
  for (const reason of Object.keys(LEFT_ALONE_BODY) as Array<keyof typeof LEFT_ALONE_BODY>) {
    const files = leftAlone.filter((item) => item.reason === reason).map((item) => item.path);
    if (files.length) parts.push(t(LEFT_ALONE_BODY[reason], { files: summarizeFiles(files) }));
  }
  return parts.length ? parts.join(" ") : undefined;
}

/** What Undo of a restore did: all of it, some of it (saying which files it left), or none. */
function undoRestoreToast(result: RunRestoreUndoResult, t: Translator): { tone: "info" | "error"; title: string; body?: string } {
  if (!result.leftAlone.length) return { tone: "info", title: t("runs.restoreUndone") };
  const body = t("runs.restoreUndoLeft", { files: summarizeFiles(result.leftAlone) });
  if (!result.reverted.length) return { tone: "error", title: t("runs.restoreUndoNothing"), body };
  return { tone: "info", title: t("runs.restoreUndonePartly", { done: String(result.reverted.length), total: String(result.reverted.length + result.leftAlone.length) }), body };
}

function RestoreConfirmModal({
  preview,
  busy,
  onCancel,
  onConfirm,
}: {
  preview: RunRestorePreview;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const none = preview.restorable.length === 0;
  return (
    <Modal
      title={t("runs.restoreTitle")}
      icon={Undo2}
      onClose={() => {
        if (!busy) onCancel();
      }}
      footer={
        none ? (
          <Button variant="primary" onClick={onCancel} autoFocus>
            {t("common.close")}
          </Button>
        ) : (
          <>
            <Button variant="ghost" disabled={busy} onClick={onCancel}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" busy={busy} onClick={onConfirm} autoFocus>
              {t("runs.restoreConfirm")}
            </Button>
          </>
        )
      }
    >
      {none ? (
        <Notice>{preview.leftAlone.length > 0 ? t("runs.restoreNoneLeft") : t("runs.restoreAlreadyBack")}</Notice>
      ) : (
        <>
          {preview.overlapping.length > 0 && (
            <Notice tone="warn" icon={AlertTriangle}>
              {t("runs.restoreOverlap", { runs: preview.overlapping.map((other) => other.title).join(", ") })}
            </Notice>
          )}
          {preview.lateEnd && (
            <Notice tone="warn" icon={AlertTriangle}>
              {t("runs.restoreLateEnd")}
            </Notice>
          )}
          <div className="muted" style={{ lineHeight: 1.55 }}>
            {t.count("runs.restoreCount", preview.restorable.length)}
            {preview.leftAlone.length > 0 ? ` ${t.count("runs.restoreLeftCount", preview.leftAlone.length)}` : ""}
          </div>
          <div className="muted" style={{ lineHeight: 1.55 }}>
            {t("runs.restoreHereToo")} {t("runs.restoreIgnoredNote")}
          </div>
          <div className="branch-list">
            {preview.restorable.map((item) => (
              <div key={item.path} className="hstack" style={{ padding: "6px 10px", borderBottom: "1px solid var(--line)" }}>
                <span className="faint" style={{ fontSize: "var(--fs-xs)", minWidth: 64 }}>
                  {t(item.action === "delete" ? "runs.restoreActionDelete" : item.action === "recreate" ? "runs.restoreActionRecreate" : "runs.restoreActionRestore")}
                </span>
                <span className="mono truncate grow">{item.path}</span>
              </div>
            ))}
          </div>
        </>
      )}
      {preview.leftAlone.length > 0 && (
        <div className="vstack" style={{ gap: 6 }}>
          <div className="list-label">{t("runs.restoreLeftHeading")}</div>
          <div className="branch-list">
            {preview.leftAlone.map((item) => (
              <div key={item.path} className="hstack" style={{ padding: "6px 10px", borderBottom: "1px solid var(--line)" }}>
                <span className="faint" style={{ fontSize: "var(--fs-xs)", minWidth: 96 }}>
                  {t(LEFT_ALONE_LABEL[item.reason])}
                </span>
                <span className="mono truncate grow">{item.path}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}

/** A bounded excerpt of this run's own saved files. No CLI log lookup or live folder diff. */
export function transcriptEnd(text: string): string {
  const end = text.trimEnd().slice(-4000);
  return end.split("\n").slice(-16).join("\n").trim();
}

/**
 * Bounded tail excerpt matching `transcriptEnd(mask ? maskSecrets(transcript) : transcript)` without
 * running full-buffer regex passes over megabyte transcripts or splitting multi-line PEM blocks or tokens.
 */
export function maskedTranscriptEnd(transcript: string, mask: boolean): string {
  let endIdx = transcript.length;
  while (endIdx > 0) {
    const code = transcript.charCodeAt(endIdx - 1);
    if (code === 32 || code === 10 || code === 13 || code === 9 || (code > 127 && /\s/.test(transcript[endIdx - 1]))) {
      endIdx -= 1;
    } else {
      break;
    }
  }
  if (endIdx === 0) return "";
  if (!mask) return transcriptEnd(transcript.slice(Math.max(0, endIdx - 4000), endIdx));
  for (const windowChars of [32_768, 131_072, endIdx]) {
    let start = Math.max(0, endIdx - windowChars);
    if (start > 0) {
      // Snap back two newlines so neither a single-line secret nor a wrapped token continuation is cut.
      const nl1 = transcript.lastIndexOf("\n", start - 1);
      const nl2 = nl1 > 0 ? transcript.lastIndexOf("\n", nl1 - 1) : -1;
      start = nl2 >= 0 ? nl2 + 1 : 0;
    }
    if (start > 0) {
      // Pull start back to an enclosing or unclosed PEM private key header before the slice window.
      // redactPem bounds both closed and unclosed PEM bodies to PEM_MAX_BODY (16 KiB), so scanning
      // at most 17,000 chars before `start` is exact without traversing megabyte prefixes.
      const pemFloor = Math.max(0, start - 17_000);
      const relBegin = transcript.slice(pemFloor, start).lastIndexOf("-----BEGIN ");
      const prevBegin = relBegin >= 0 ? pemFloor + relBegin : -1;
      if (prevBegin >= 0) {
        const prevEnd = transcript.indexOf("-----END ", prevBegin);
        if (prevEnd === -1 || prevEnd >= start) {
          const pemLineStart = prevBegin > 0 ? transcript.lastIndexOf("\n", prevBegin - 1) : -1;
          start = pemLineStart >= 0 ? pemLineStart + 1 : 0;
        }
      }
    }
    const masked = maskSecrets(transcript.slice(start, endIdx));
    if (start === 0 || masked.length >= 4000) return transcriptEnd(masked);
  }
  return transcriptEnd(maskSecrets(transcript.slice(0, endIdx)));
}

/** Use only the saved short status, excluding git command headings and the diffstat. */
export function runPaths(snapshot: string): string[] {
  const block = snapshot.split("git status --short\n", 2)[1]?.split("\n\n", 1)[0] ?? "";
  return block.split("\n").filter((line) => /^[ MADRCU?!T]{2} .+/.test(line));
}

function RunOverview({ transcript, snapshot, changes, show }: { transcript: string; snapshot: string; changes: string | null; show: (tab: Tab) => void }) {
  const t = useT();
  const { active } = usePrivacy();
  const excerpt = useMemo(() => maskedTranscriptEnd(transcript, active), [transcript, active]);
  const paths = useMemo(() => (!active && changes && changes !== "No changes" ? runPaths(snapshot) : []), [active, changes, snapshot]);
  return (
    <div className="page-body">
      <div className="vstack page-narrow run-overview">
        <section className="task-section">
          <div className="task-section-head">
            <h2 className="grow">{t("run.transcriptEnd")}</h2>
            <Button size="sm" icon={ScrollText} onClick={() => show("transcript")}>{t("run.tab.transcript")}</Button>
          </div>
          {excerpt ? <pre className="pre">{excerpt}</pre> : <Notice>{t("run.noTranscript")}</Notice>}
        </section>
        <section className="task-section">
          <div className="task-section-head">
            <h2 className="grow">{changesFor(changes, t) || t("run.tab.changes")}</h2>
            <Button size="sm" icon={GitCompare} onClick={() => show("changes")}>{t("run.tab.changes")}</Button>
          </div>
          {paths.length > 0 && (
            <>
              <div className="faint">{t("run.treeAtExit")}</div>
              <pre className="pre">{paths.slice(0, 12).join("\n")}{paths.length > 12 && "\n…"}</pre>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

const RUNNING_TOPICS: Topic[] = ["runs", "live"];
const DONE_TOPICS: Topic[] = ["runs"];

export function RunDetail({
  runId,
  embedded,
  onPrev,
  onNext,
}: {
  runId: string;
  embedded?: boolean;
  /** While reviewing: open the previous run waiting. */
  onPrev?: () => void;
  /** While reviewing: open the next run waiting. */
  onNext?: () => void;
}) {
  const t = useT();
  const { go } = useNav();
  const { push, fail } = useToast();
  // A running run follows its terminal; a finished one changes only when the runs do. Its files
  // are large and don't move with the clock, so the 30 s refresh skips them and they aren't kept.
  const bundle = useQuery(`run:${runId}`, (data) => (data?.run.status === "running" ? RUNNING_TOPICS : DONE_TOPICS), () => call("runs.get", runId), {
    keep: false,
    poll: false,
  });
  const engines = useEngines().data ?? [];
  const shownPath = useShownPath();
  const shownText = useShownText();
  // Each run reopens on the tab it was last read on.
  const finished = bundle.data && bundle.data.run.status !== "running" && !bundle.data.run.live;
  const [savedTab, setTab] = usePlace<Tab>("run.tab", runId, finished && bundle.data?.files.transcript.trim() ? "overview" : "session", isTab);
  const tab = !finished && savedTab === "overview" ? "session" : savedTab;
  // On a narrow tile the header's secondary buttons keep their icons and tooltips, so the title has room.
  const narrow = useNarrowStage();
  const run = bundle.data?.run;
  const files = bundle.data?.files;
  const restore = bundle.data?.restore ?? "missing";
  const shownTranscript = useMemo(() => (tab === "transcript" && files?.transcript ? shownText(files.transcript) : ""), [tab, files?.transcript, shownText]);
  const heading = useRef<HTMLHeadingElement>(null);
  const terminal = useRef<TerminalHandle>(null);
  const [restorePreview, setRestorePreview] = useState<RunRestorePreview | null>(null);

  // Opening a finished run marks it reviewed, once per visit: "Put it back in Needs review" from
  // its menu then stays put instead of being marked again as the run reloads.
  const marked = useRef<string | null>(null);
  useEffect(() => {
    if (!run || run.status === "running" || marked.current === run.id) return;
    marked.current = run.id;
    if (!run.openedAt) void call("runs.markOpened", run.id, true).catch(() => undefined);
  }, [run]);

  const [cont, continuing] = useAction(async (followUp?: string) => {
    if (!run) return;
    const next = await call("runs.continue", run.id, undefined, followUp);
    if (next.chatId && run.agentId) go({ view: "agents", agentId: run.agentId, tab: "chats", chatId: next.chatId });
    else if (next.chatId) go({ view: "chat", chatId: next.chatId });
    else if (next.taskId) go({ view: "tasks", taskId: next.taskId });
    else go({ view: "runs", runId: next.runId });
    push("success", t("run.continued"), t("run.continuedBody"));
  }, t("tasks.continueFailed"));
  const [stop, stopping] = useAction(async () => run && call("runs.stop", run.id), t("run.stopFailed"));
  const [copyMarkdown] = useAction(async () => {
    if (!run) return;
    await call("app.copyText", await call("runs.markdown", run.id));
    push("success", t("runs.markdownCopied"), t("runs.markdownCopiedBody"));
  }, t("runs.markdownFailed"));
  const agents = useAgents().data ?? [];
  const [handOff, handingOff] = useAction(async (agentId: string) => {
    if (!run) return;
    const task = await call("tasks.handOff", run.id, agentId);
    go({ view: "tasks", taskId: task.id });
    push("success", t("handoff.done", { agent: agents.find((agent) => agent.id === agentId)?.name ?? "" }), t("handoff.doneBody"));
  }, t("handoff.failed"));
  const [askRestore, previewingRestore] = useAction(async () => {
    if (!run) return;
    setRestorePreview(await call("runs.restorePreview", run.id));
  }, t("runs.restoreFailed"));
  const [confirmRestore, applyingRestore] = useAction(async () => {
    if (!run || !restorePreview) return;
    // Exactly what the preview showed: a file that changed since is left alone.
    const result = await call(
      "runs.restore",
      run.id,
      restorePreview.restorable.map((item) => ({ path: item.path, expect: item.expect })),
    );
    setRestorePreview(null);
    if (result.restored.length === 0) {
      push("info", t("runs.restoreNothingDone"), leftAloneBody(result.leftAlone, t));
      return;
    }
    push(
      "success",
      t.count("runs.restoredTitle", result.restored.length),
      leftAloneBody(result.leftAlone, t),
      result.undo
        ? {
            label: t("common.undo"),
            run: () =>
              void call("runs.undoRestore", result.undo!)
                .then((undone) => {
                  const toast = undoRestoreToast(undone, t);
                  push(toast.tone, toast.title, toast.body);
                })
                .catch((error: unknown) => fail(error, t("common.undoFailed"))),
          }
        : undefined,
    );
  }, t("runs.restoreFailed"));

  if (bundle.error) return <Empty icon={ScrollText} title={t("runs.notFound")}>{bundle.error}</Empty>;
  if (!run || !files) {
    return (
      <div className="main">
        <Skeleton page rows={6} />
      </div>
    );
  }

  const engine = engines.find((item) => item.id === run.engine);
  const isLocalRun = run.engine === LOCAL_ENGINE_ID || Boolean(run.localModel);
  const engineSummary = isLocalRun
    ? [t("pane.local"), run.localModel ? shortLocalModel(run.localModel) : "", run.localHarness].filter(Boolean).join(" · ")
    : (engine?.label ?? run.engine);
  const place = routeForRun(run);
  const openLabel = t(place.view === "agents" ? "run.openIn.agents" : place.view === "chat" ? "run.openIn.chat" : place.view === "tasks" ? "run.openIn.tasks" : "run.openIn.code");
  const canOpenElsewhere = place.view !== "runs";

  return (
    <div className="main">
      <div className="page-head">
        <div className="vstack grow" style={{ gap: 1 }}>
          <h1 className="truncate" ref={heading} tabIndex={-1} {...tipProps(run.title)}>
            {run.title}
          </h1>
          {/* How it ended on the second line, so the title has the width beside the buttons. */}
          <div className="sub run-head-sub">
            <StatusChip status={run.status} exitCode={run.exitCode} signal={run.signal} result={run.result} origin={run.origin} cutOff={run.cutOff} />
            {isLocalRun && (
              <Chip tone="accent" title={run.localModel ?? undefined}>
                {run.localModel ? `${t("pane.local")} · ${shortLocalModel(run.localModel)}` : t("pane.local")}
              </Chip>
            )}
            {run.agyOrchestrator?.enabled && <Chip tone="accent">{formatAgyOrchestratorSummary(run.agyOrchestrator)}</Chip>}
            {run.changes && <Chip icon={FileDiff}>{changesFor(run.changes, t)}</Chip>}
            <span className="truncate">
              {t(ORIGIN_KEY[run.origin])} · {engineSummary} ·{" "}
              <span className="mono" {...tipProps(shownPath(run.cwd))}>
                {leafFolder(shownPath(run.cwd))}
              </span>{" "}
              · {t("run.started")} <TimeAgo iso={run.startedAt} /> · <Elapsed start={run.startedAt} end={run.endedAt} />
            </span>
          </div>
        </div>
        {run.live && run.ptyId && <WaitingChip ptyId={run.ptyId} focusBack={() => (terminal.current ?? heading.current)?.focus()} />}
        {canOpenElsewhere && !embedded && (
          <Button size="sm" icon={ArrowUpRight} tip={narrow ? openLabel : undefined} onClick={() => go(place)}>
            {narrow ? null : openLabel}
          </Button>
        )}
        {run.status !== "running" && agents.length > 0 && (
          <MenuButton
            size="sm"
            icon={Forward}
            busy={handingOff}
            tip={narrow ? t("handoff.button") : t("handoff.tip")}
            items={agents.map((agent) => ({ label: agent.id === run.agentId ? t("handoff.again", { agent: agent.name }) : agent.name, icon: Bot, onSelect: () => void handOff(agent.id) }))}
          >
            {narrow ? null : t("handoff.button")}
          </MenuButton>
        )}
        {run.status === "running" ? (
          <Button size="sm" icon={Square} busy={stopping} onClick={() => void stop()}>
            {t("tasks.stop")}
          </Button>
        ) : (
          <Button size="sm" variant="primary" icon={RotateCcw} busy={continuing} onClick={() => void cont()}>
            {t("common.continue")}
          </Button>
        )}
        {onPrev && <Button size="sm" variant="ghost" icon={ChevronsLeft} tip={t("runs.prevTip")} kbd={shortcutKeys("runs.prev")} onClick={onPrev} />}
        {onNext && (
          <Button size="sm" icon={ChevronsRight} tip={t("runs.nextTip")} kbd={shortcutKeys("runs.next")} onClick={onNext}>
            {narrow ? null : t("runs.next")}
          </Button>
        )}
        <MenuButton
          size="sm"
          variant="ghost"
          icon={MoreHorizontal}
          title={t("runs.more")}
          items={[
            { label: t("runs.openFolder"), icon: FolderOpen, onSelect: () => void call("app.openPath", run.cwd) },
            ...(run.status === "running"
              ? []
              : [
                  { label: t("runs.copyMarkdown"), icon: Copy, onSelect: () => void copyMarkdown() },
                  {
                    label: run.openedAt ? t("runs.unreview") : t("runs.markReviewed"),
                    icon: run.openedAt ? ListRestart : CheckCheck,
                    onSelect: () => void call("runs.markOpened", run.id, !run.openedAt),
                  },
                ]),
            ...(restore === "in-copy"
              ? []
              : [
                  "sep" as const,
                  {
                    label: t("runs.restore"),
                    icon: Undo2,
                    disabled: restore !== "ready" || previewingRestore || applyingRestore,
                    note: restoreNote(restore, t),
                    onSelect: () => void askRestore(),
                  },
                ]),
          ]}
        />
      </div>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          ...(finished ? [{ value: "overview" as const, label: t("tasks.tab.overview"), icon: LayoutList }] : []),
          { value: "session", label: run.live ? t("run.tab.live") : t("run.tab.screen"), icon: TerminalSquare },
          { value: "changes", label: t("run.tab.changes"), icon: GitCompare },
          { value: "prompt", label: t("run.tab.prompt"), icon: FileText },
          { value: "transcript", label: t("run.tab.transcript"), icon: ScrollText },
          { value: "details", label: t("run.tab.details"), icon: Info },
        ]}
      />
      {run.status === "running" && run.result === "question" && (
        <div style={{ padding: "10px 16px 0" }}>
          <Notice tone="warn">{t("routines.questionNote")}</Notice>
        </div>
      )}
      {run.error && run.status !== "running" && (
        <div style={{ padding: "10px 16px 0" }}>
          <Notice tone={run.status === "failed" ? "bad" : "warn"}>{coreText(run.error)}</Notice>
        </div>
      )}
      {tab === "overview" && <RunOverview key={run.id} transcript={files.transcript} snapshot={files.git} changes={run.changes} show={setTab} />}
      <PtyInView ptyId={tab === "session" && run.live ? run.ptyId : null} />
      {tab === "session" &&
        (run.live && run.ptyId ? (
          <LiveTerminal key={run.ptyId} ref={terminal} ptyId={run.ptyId} cwd={run.cwd} autoFocus />
        ) : (
          <ReplayTerminal ansi={files.screen || files.scrollback} cwd={run.cwd} />
        ))}
      {tab === "changes" && (
        <ChangesTab
          run={run}
          snapshot={files.git}
          patchSaved={files.patchSaved}
          onContinueWithNotes={run.status !== "running" ? (formatted) => cont(formatted) : null}
        />
      )}
      {tab === "prompt" && (
        <div className="page-body vstack">
          {files.preamble.trim() ? (
            <pre className="pre">{files.preamble}</pre>
          ) : files.prompts.trim() ? (
            <>
              <span className="faint">{t("run.youTyped")}</span>
              <pre className="pre">{files.prompts}</pre>
            </>
          ) : (
            <Notice>
              {run.origin === "code" ? t("run.typedNoPrompt") : t("run.noPrompt")}
            </Notice>
          )}
        </div>
      )}
      {tab === "transcript" && (
        <div className="page-body vstack">
          {files.transcript.trim() ? (
            <>
              <div className="hstack">
                <Button size="sm" icon={Copy} onClick={() => void navigator.clipboard.writeText(files.transcript).then(() => push("success", t("run.transcriptCopied")))}>
                  {t("common.copy")}
                </Button>
                <span className="faint">{t("run.transcriptNote")}</span>
              </div>
              <pre className="pre">{shownTranscript}</pre>
            </>
          ) : run.status === "running" && run.live && run.ptyId ? (
            <TranscriptSoFar ptyId={run.ptyId} />
          ) : (
            <Notice>{run.status === "running" ? t("run.transcriptLater") : t("run.noTranscript")}</Notice>
          )}
        </div>
      )}
      {tab === "details" && (
        <div className="page-body">
          <dl className="run-details">
            {(
              [
                ["run.detail.id", run.id],
                ["run.detail.origin", t(ORIGIN_KEY[run.origin])],
                ["run.detail.engine", engine?.label ?? run.engine],
                // Streamer Mode masks the folders, and a secret or home folder in the command line.
                ["run.detail.command", shownText(run.argv.join(" "))],
                ["run.detail.folder", shownPath(run.cwd)],
                ["run.detail.started", new Date(run.startedAt).toLocaleString(t.language)],
                ["run.detail.ended", run.endedAt ? new Date(run.endedAt).toLocaleString(t.language) : "—"],
                ["run.detail.exit", run.signal ? t("pane.exitSignal", { signal: run.signal }) : String(run.exitCode ?? "—")],
                ["run.detail.gitStart", run.gitStart ?? "—"],
                ["run.detail.savedDiff", files.patchSaved ? "diff.patch" : "—"],
                ["run.detail.continues", run.continuedFrom ?? "—"],
                ["run.detail.runFolder", shownPath(run.dir)],
              ] as Array<[Key, string]>
            ).map(([label, value]) => (
              <div key={label}>
                <dt>{t(label)}</dt>
                <dd className="mono">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="hstack" style={{ marginTop: 10 }}>
            <Button size="sm" icon={FolderOpen} onClick={() => void call("app.openPath", run.dir)}>
              {t("run.openRunFolder")}
            </Button>
          </div>
        </div>
      )}
      {restorePreview && (
        <RestoreConfirmModal
          preview={restorePreview}
          busy={applyingRestore}
          onCancel={() => setRestorePreview(null)}
          onConfirm={() => void confirmRestore()}
        />
      )}
    </div>
  );
}

/** Tells the session watch which run terminal is in front of you, so its glow clears. */
function PtyInView({ ptyId }: { ptyId: string | null }) {
  useEffect(() => {
    setPtyInView("run", ptyId);
    return () => setPtyInView("run", null);
  }, [ptyId]);
  return null;
}
