import { BellRing, BookOpen, Check, Eye, FileText, History, Inbox, MessagesSquare, Monitor, MoreHorizontal, Pencil, Plus, Radar, RotateCcw, Settings, Square, SquareTerminal, Trash2, X } from "lucide-react";
import { useContext, useEffect, useMemo, useState } from "react";
import type { LiveSession } from "../../../shared/api.js";
import { worthSaying } from "../../../shared/waits.js";
import { call, useLive, useNow, useOrchestrator, useProactiveVoice, useRemoteMachines, useSettings, useWorkspaces } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Input, Popover, Sheet } from "../../components/ui.js";
import { doingText } from "../../doing-text.js";
import { useT } from "../../i18n/index.js";
import { useAction, useDeleted, useNav, useToast } from "../../state.js";
import { LearnedReactions } from "./Reactions.js";
import { isCodingCli, LeaveBar } from "./shared.js";

/** Header chip listing all active coding CLIs, with quick jump, independent Auto-reply toggle, Watch status, and stop. */
export function RunningPill() {
  const t = useT();
  const { go } = useNav();
  const { fail } = useToast();
  const leaveBar = useContext(LeaveBar);
  const live = useLive().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const view = useOrchestrator().data;
  const now = useNow(20_000);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [togglingAuto, setTogglingAuto] = useState<ReadonlySet<string>>(() => new Set());
  const clis = live.filter(isCodingCli);
  const own = clis.filter((item) => item.orchestrated);
  const working = clis.some((item) => item.working);

  const statusByPtyId = useMemo(() => {
    const map = new Map<string, NonNullable<NonNullable<typeof view>["runningStatuses"]>[number]>();
    for (const status of view?.runningStatuses ?? []) map.set(status.ptyId, status);
    return map;
  }, [view?.runningStatuses]);

  const watchedPtyIds = useMemo(() => {
    const set = new Set<string>();
    for (const cli of view?.watch?.watched ?? []) {
      if (cli.ptyId && !cli.closed) set.add(cli.ptyId);
    }
    return set;
  }, [view?.watch?.watched]);

  useEffect(() => {
    if (!clis.length) setAnchor(null);
  }, [clis.length]);

  const [stopAll, stoppingAll] = useAction(async () => {
    await Promise.all(own.map((item) => (item.runId ? call("runs.stop", item.runId) : call("pty.kill", item.ptyId))));
    setAnchor(null);
  }, t("orch.failed"));

  if (!clis.length) return null;

  const stopOne = async (ptyId: string, runId: string | null) => {
    try {
      await (runId ? call("runs.stop", runId) : call("pty.kill", ptyId));
    } catch (error: unknown) {
      fail(error, t("orch.failed"));
    }
  };

  const toggleAutoReply = async (ptyId: string, currentlyAuto: boolean) => {
    if (togglingAuto.has(ptyId)) return;
    setTogglingAuto((prev) => new Set(prev).add(ptyId));
    try {
      const ok = await call("orchestrator.crew", ptyId, currentlyAuto ? "pause" : "auto");
      if (!ok) fail(new Error(t("orch.failed")), t("orch.failed"));
    } catch (error: unknown) {
      fail(error, t("orch.failed"));
    } finally {
      setTogglingAuto((prev) => {
        const next = new Set(prev);
        next.delete(ptyId);
        return next;
      });
    }
  };

  const wsName = (wsId: string | null) => (wsId ? workspaces.find((w) => w.id === wsId)?.name : undefined);
  const doing = (item: LiveSession) => doingText(t, worthSaying(item.doing), now);
  const labelCounts = new Map<string, number>();
  for (const item of clis) {
    const base = `${item.program || item.title}::${item.workspaceId ?? ""}`;
    labelCounts.set(base, (labelCounts.get(base) ?? 0) + 1);
  }

  return (
    <>
      <button
        type="button"
        className={`viby-chip running-pill${working ? " working" : ""}`}
        aria-expanded={Boolean(anchor)}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        <SquareTerminal size={12} />
        <span>
          {t("orch.team")} · {clis.length}
        </span>
      </button>
      {anchor && (
        <Popover anchor={anchor} align="end" onClose={() => setAnchor(null)}>
          <div className="viby-review-popover viby-threads-popover">
            <div className="viby-detail-head">
              <strong className="grow">{t("orch.team")}</strong>
              {own.length > 0 && (
                <Button size="sm" variant="danger" busy={stoppingAll} onClick={() => void stopAll()}>
                  {t("orch.stopAll")}
                </Button>
              )}
            </div>
            <div className="orch-review-list">
              {clis.map((item) => {
                const status = statusByPtyId.get(item.ptyId);
                const autoReply = Boolean(status?.autoReply);
                const watched = Boolean(status?.watched ?? watchedPtyIds.has(item.ptyId));
                const baseKey = `${item.program || item.title}::${item.workspaceId ?? ""}`;
                const duplicated = (labelCounts.get(baseKey) ?? 0) > 1;
                const displayName = duplicated && status?.handle ? status.handle : (item.program || item.title);
                const busyAuto = togglingAuto.has(item.ptyId);
                return (
                  <div key={item.ptyId} className="orch-member row" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className="menu-item grow"
                      style={{ minWidth: 0 }}
                      onClick={() => {
                        setAnchor(null);
                        leaveBar?.();
                        go({ view: "code", workspaceId: item.workspaceId ?? undefined, ptyId: item.ptyId });
                      }}
                    >
                      <span className={`viby-dot${item.working ? " working" : ""}`} />
                      <span className="vstack grow" style={{ gap: 1, minWidth: 0 }}>
                        <span className="truncate">
                          {displayName}
                          {wsName(item.workspaceId) ? ` · ${wsName(item.workspaceId)}` : ""}
                        </span>
                        {doing(item) && <span className="menu-note truncate">{doing(item)}</span>}
                      </span>
                      {watched && (
                        <span className="viby-tag" {...tipProps(t("orch.watched"))}>
                          <Eye size={10} style={{ verticalAlign: "-1px", marginRight: 2 }} />
                          {t("orch.watched")}
                        </span>
                      )}
                      {item.orchestrated && !watched && <span className="viby-tag">{t("orch.mine")}</span>}
                    </button>
                    <button
                      type="button"
                      className={`viby-chip${autoReply ? " action" : ""}`}
                      aria-pressed={autoReply}
                      disabled={busyAuto}
                      data-testid={`running-auto-reply-${item.ptyId}`}
                      {...tipProps(autoReply ? t("orch.crew.pause") : t("orch.autoReplyTip"))}
                      onClick={() => void toggleAutoReply(item.ptyId, autoReply)}
                    >
                      <MessagesSquare size={11} />
                      <span>{t("orch.crew.auto")}</span>
                    </button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={Square}
                      tip={t("orch.stopOne")}
                      onClick={() => void stopOne(item.ptyId, item.runId)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}

/** Popover button to search, switch, rename, create, or delete Viby conversation threads. */
export function ThreadsButton() {
  const t = useT();
  const { fail } = useToast();
  const deletedToast = useDeleted();
  const view = useOrchestrator().data;
  const threads = view?.threads ?? [];
  const activeId = view?.activeThreadId ?? "";
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");

  const q = query.trim().toLowerCase();
  const shown = q
    ? threads.filter((item) => item.title.toLowerCase().includes(q) || item.preview.toLowerCase().includes(q))
    : threads;

  const commitRename = async (id: string) => {
    const clean = draftTitle.trim();
    setEditingId(null);
    if (!clean) return;
    try {
      await call("orchestrator.renameThread", id, clean);
    } catch (error: unknown) {
      fail(error, t("orch.failed"));
    }
  };

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon={History}
        aria-expanded={Boolean(anchor)}
        tip={t("orch.threads")}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      >
        {threads.length > 1 ? String(threads.length) : undefined}
      </Button>
      {anchor && (
        <Popover anchor={anchor} align="end" onClose={() => setAnchor(null)}>
          <div className="viby-review-popover viby-threads-popover">
            <div className="viby-threads-head">
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("orch.threadsSearch")}
                aria-label={t("orch.threadsSearch")}
                autoFocus
              />
              <Button
                size="sm"
                icon={Plus}
                onClick={() => {
                  setAnchor(null);
                  void call("orchestrator.clear").catch((error: unknown) => fail(error, t("orch.failed")));
                }}
              >
                {t("orch.new")}
              </Button>
            </div>
            <div className="orch-review-list">
              {shown.length === 0 ? (
                <p className="small faint viby-threads-empty">{t("orch.threadsEmpty")}</p>
              ) : (
                shown.map((item) => {
                  const active = item.id === activeId;
                  if (editingId === item.id) {
                    return (
                      <div key={item.id} className="viby-thread-row">
                        <Input
                          value={draftTitle}
                          onChange={(event) => setDraftTitle(event.target.value)}
                          autoFocus
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                            if (event.key === "Enter") void commitRename(item.id);
                            else if (event.key === "Escape") setEditingId(null);
                          }}
                        />
                        <Button size="sm" variant="ghost" icon={Check} onClick={() => void commitRename(item.id)} />
                        <Button size="sm" variant="ghost" icon={X} onClick={() => setEditingId(null)} />
                      </div>
                    );
                  }
                  return (
                    <div key={item.id} className={`viby-thread-row${active ? " active" : ""}`}>
                      <button
                        type="button"
                        className="menu-item grow"
                        onClick={() => {
                          setAnchor(null);
                          void call("orchestrator.selectThread", item.id).catch((error: unknown) => fail(error, t("orch.failed")));
                        }}
                      >
                        <span className="vstack grow" style={{ gap: 2, minWidth: 0, textAlign: "left" }}>
                          <span className="truncate">{item.title}</span>
                          {item.preview && <span className="faint small truncate">{item.preview}</span>}
                        </span>
                      </button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Pencil}
                        tip={t("orch.threadRename")}
                        onClick={() => {
                          setDraftTitle(item.title);
                          setEditingId(item.id);
                        }}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Trash2}
                        tip={t("common.delete")}
                        onClick={() => {
                          void call("orchestrator.deleteThread", item.id)
                            .then((deleted) => deletedToast(item.title, deleted))
                            .catch((error: unknown) => fail(error, t("orch.failed")));
                        }}
                      />
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </Popover>
      )}
    </>
  );
}

/** Header chip to jump straight from Viby to the Remote desktop & sessions view. */
export function RemoteButton({ onlyWhenActive = false }: { onlyWhenActive?: boolean } = {}) {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const machines = useRemoteMachines().data ?? [];
  if (onlyWhenActive && machines.length === 0) return null;
  const working = machines.some((item) => item.state === "working");
  const waiting = machines.some((item) => item.state === "waiting");
  const online = machines.some((item) => item.state === "working" || item.state === "waiting" || item.state === "idle");

  return (
    <button
      type="button"
      className={`viby-chip remote-open-pill${working || waiting ? " working" : ""}`}
      aria-label={t("remote.openFromViby")}
      {...tipProps(t("remote.openFromVibyTip"))}
      onClick={() => {
        leaveBar?.();
        go({ view: "remote" });
      }}
    >
      <Monitor size={12} />
      {online && <span className={`viby-dot${working || waiting ? " working" : ""}`} aria-hidden />}
      <span>{machines.length > 0 ? `${t("remote.openFromViby")} · ${machines.length}` : t("remote.openFromViby")}</span>
    </button>
  );
}

/** Compact overflow menu consolidating secondary Viby tools so the header stays calm and uncluttered. */
export function VibyMoreButton({
  hasMemory,
  rambleCount,
  reminderCount,
  canNew,
  onOpenProactive,
  onOpenReminders,
  onOpenRambles,
  onOpenMemory,
  onNew,
}: {
  hasMemory?: boolean;
  rambleCount: number;
  reminderCount: number;
  canNew: boolean;
  onOpenProactive: () => void;
  onOpenReminders: () => void;
  onOpenRambles: () => void;
  onOpenMemory: () => void;
  onNew: () => void;
}) {
  const t = useT();
  const { go } = useNav();
  const leaveBar = useContext(LeaveBar);
  const settings = useSettings().data;
  const proactive = useProactiveVoice().data;
  const machines = useRemoteMachines().data ?? [];
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const pvMode = settings?.orchestrator.proactiveVoice?.mode ?? "off";
  const activeProactiveRules = (proactive?.watches ?? []).filter((item) => item.active).length;

  const choose = (fn: () => void) => {
    setAnchor(null);
    fn();
  };

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon={MoreHorizontal}
        aria-label={t("orch.moreTools")}
        aria-expanded={Boolean(anchor)}
        data-tour="viby-more"
        tip={t("orch.moreTools")}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
      />
      {anchor && (
        <Popover anchor={anchor} align="end" onClose={() => setAnchor(null)}>
          <div className="viby-more-popover">
            <button type="button" className="menu-item" onClick={() => choose(onOpenProactive)}>
              <Radar size={13} />
              <span className="grow">{t("proactiveRule.title")}</span>
              <span className="menu-note">
                {pvMode === "off"
                  ? t("proactive.mode.off")
                  : activeProactiveRules > 0
                    ? String(activeProactiveRules)
                    : t(`proactive.mode.${pvMode}`)}
              </span>
            </button>
            <button type="button" className="menu-item" onClick={() => choose(onOpenReminders)}>
              <BellRing size={13} />
              <span className="grow">{t("reminder.title")}</span>
              {reminderCount > 0 && <span className="menu-note mono">{reminderCount}</span>}
            </button>
            <button type="button" className="menu-item" onClick={() => choose(onOpenRambles)}>
              <Inbox size={13} />
              <span className="grow">{t("orch.ramble.title")}</span>
              {rambleCount > 0 && <span className="menu-note mono">{rambleCount}</span>}
            </button>
            <button type="button" className="menu-item" onClick={() => choose(onOpenMemory)}>
              {hasMemory ? <BookOpen size={13} /> : <FileText size={13} />}
              <span className="grow">{t("orch.memoryTitle")}</span>
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={() =>
                choose(() => {
                  leaveBar?.();
                  go({ view: "remote" });
                })
              }
            >
              <Monitor size={13} />
              <span className="grow">{t("remote.openFromViby")}</span>
              {machines.length > 0 && <span className="menu-note mono">{machines.length}</span>}
            </button>
            <div className="menu-sep" />
            {canNew && (
              <button type="button" className="menu-item" onClick={() => choose(onNew)}>
                <RotateCcw size={13} />
                <span className="grow">{t("orch.new")}</span>
              </button>
            )}
            <button
              type="button"
              className="menu-item"
              onClick={() =>
                choose(() => {
                  leaveBar?.();
                  go({ view: "settings", section: "orchestrator" });
                })
              }
            >
              <Settings size={13} />
              <span className="grow">{t("orch.openSettings")}</span>
            </button>
          </div>
        </Popover>
      )}
    </>
  );
}

/** Button toggling Viby's durable memory sheet (`~/.config/vibeforge/viby.md`). */
export function MemoryButton({ hasMemory, onOpen }: { hasMemory?: boolean; onOpen: () => void }) {
  const t = useT();
  return (
    <Button
      size="sm"
      variant="ghost"
      icon={hasMemory ? BookOpen : FileText}
      pressed={Boolean(hasMemory)}
      tip={t("orch.memoryTitle")}
      onClick={onOpen}
    />
  );
}

/** Plain-text editor sheet for `~/.config/vibeforge/viby.md`. */
export function VibyMemorySheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { push, fail } = useToast();
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    void call("orchestrator.readMemory")
      .then((content) => {
        if (!active) return;
        setText(content);
        setLoaded(true);
      })
      .catch((error: unknown) => {
        if (active) fail(error, t("orch.failed"));
      });
    return () => {
      active = false;
    };
  }, [fail, t]);

  const [save, saving] = useAction(async (nextText: string) => {
    await call("orchestrator.writeMemory", nextText);
    push("info", t("orch.memorySaved"));
    onClose();
  }, t("orch.failed"));

  return (
    <Sheet onClose={onClose} width={520} label={t("orch.memoryTitle")}>
      <div className="vstack" style={{ gap: 12, padding: 16 }}>
        <div className="row" style={{ gap: 8 }}>
          <strong className="grow">{t("orch.memoryTitle")}</strong>
          <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} onClick={onClose} />
        </div>
        <p className="small faint" {...tipProps("~/.config/vibeforge/viby.md")}>
          {t("orch.memoryHint")}
        </p>
        <textarea
          className="input mono viby-memory-box"
          value={text}
          disabled={!loaded}
          onChange={(event) => setText(event.target.value)}
          placeholder={t("orch.memoryPlaceholder")}
          rows={14}
        />
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm" variant="ghost" disabled={!loaded || saving || !text.trim()} onClick={() => setText("")}>
            {t("orch.memoryClear")}
          </Button>
          <span className="grow" />
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button size="sm" variant="primary" disabled={!loaded} busy={saving} onClick={() => void save(text)}>
            {t("common.save")}
          </Button>
        </div>
        <LearnedReactions />
      </div>
    </Sheet>
  );
}
