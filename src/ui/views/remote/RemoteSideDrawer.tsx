import {
  AudioLines,
  ChevronDown,
  ChevronRight,
  FileDiff,
  ImagePlus,
  Play,
  Plus,
  RotateCcw,
  Send,
  Square,
  SquareTerminal,
  X,
} from "lucide-react";
import { type ChangeEvent, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DeskSession,
  PhoneKeyName,
  RemoteDeskPayload,
  RemoteDiffPayload,
  RemoteMachine,
  RemoteOrchestratorPayload,
  RemoteSessionPayload,
} from "../../../shared/api.js";
import { call } from "../../api.js";
import { Button, Chip, cx, Input, Select, Spinner, Tabs, TextArea } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { maskPath, maskSecrets, usePrivacy } from "../../privacy.js";
import { useAction } from "../../state.js";
import { pollWhileShown } from "../../visible-poll.js";
import { shownMachineName } from "./RemoteMachineBar.js";

export type RemoteDrawerTab = "sessions" | "viby";

const QUICK_TERM_KEYS: ReadonlyArray<{ id: PhoneKeyName; label: string }> = [
  { id: "enter", label: "Enter" },
  { id: "esc", label: "Esc" },
  { id: "up", label: "↑" },
  { id: "down", label: "↓" },
  { id: "tab", label: "Tab" },
];

const MAX_REMOTE_VIBY_IMAGES = 4;

function sessionIdentity(session: Pick<DeskSession, "ptyId" | "runId" | "startedAt" | "title">): string {
  return `${session.ptyId ?? "none"}:${session.runId ?? "none"}:${session.startedAt}:${session.title}`;
}

export function RemoteSideDrawer({
  machine,
  open,
  tab,
  onTabChange,
  strictOffline,
  vibyAttachments,
  onChangeVibyAttachments,
  initialDesk = null,
  initialOrchestrator = null,
  initialExpandedPtyId = null,
  initialSessionDetail = null,
  initialLauncherOpen = false,
}: {
  machine: RemoteMachine;
  open: boolean;
  tab: RemoteDrawerTab;
  onTabChange: (next: RemoteDrawerTab) => void;
  strictOffline: boolean;
  vibyAttachments: readonly string[];
  onChangeVibyAttachments: (next: string[]) => void;
  initialDesk?: RemoteDeskPayload | null;
  initialOrchestrator?: RemoteOrchestratorPayload | null;
  initialExpandedPtyId?: string | null;
  initialSessionDetail?: RemoteSessionPayload | null;
  initialLauncherOpen?: boolean;
}) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const shownName = shownMachineName(machine.name, privacyOn);

  if (!open) return null;

  const liveSessionTotal = machine.workingCount + machine.waitingCount;

  return (
    <aside className="remote-drawer" aria-label={t("remote.toggleDrawer")}>
      <div className="remote-drawer-tabs">
        <Tabs<RemoteDrawerTab>
          value={tab}
          onChange={onTabChange}
          tabs={[
            {
              value: "sessions",
              label: t("remote.tab.sessions"),
              icon: SquareTerminal,
              badge: liveSessionTotal > 0 ? <span className="remote-tab-badge">{liveSessionTotal}</span> : undefined,
            },
            {
              value: "viby",
              label: t("remote.tab.viby"),
              icon: AudioLines,
              badge:
                vibyAttachments.length > 0 ? (
                  <span className="remote-tab-badge">{vibyAttachments.length}</span>
                ) : undefined,
            },
          ]}
        />
      </div>

      <div className="remote-drawer-body">
        {tab === "sessions" ? (
          <RemoteSessionsPane
            key={machine.id}
            machine={machine}
            shownName={shownName}
            privacyOn={privacyOn}
            strictOffline={strictOffline}
            initialDesk={initialDesk}
            initialExpandedPtyId={initialExpandedPtyId}
            initialSessionDetail={initialSessionDetail}
            initialLauncherOpen={initialLauncherOpen}
          />
        ) : (
          <RemoteVibyPane
            key={machine.id}
            machine={machine}
            shownName={shownName}
            privacyOn={privacyOn}
            strictOffline={strictOffline}
            attachments={vibyAttachments}
            onChangeAttachments={onChangeVibyAttachments}
            initialOrchestrator={initialOrchestrator}
          />
        )}
      </div>
    </aside>
  );
}

function RemoteSessionsPane({
  machine,
  shownName,
  privacyOn,
  strictOffline,
  initialDesk,
  initialExpandedPtyId,
  initialSessionDetail,
  initialLauncherOpen,
}: {
  machine: RemoteMachine;
  shownName: string;
  privacyOn: boolean;
  strictOffline: boolean;
  initialDesk: RemoteDeskPayload | null;
  initialExpandedPtyId: string | null;
  initialSessionDetail: RemoteSessionPayload | null;
  initialLauncherOpen: boolean;
}) {
  const t = useT();

  const [desk, setDesk] = useState<RemoteDeskPayload | null>(initialDesk);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [expandedTarget, setExpandedTarget] = useState<{ ptyId: string; runId: string } | null>(() =>
    initialExpandedPtyId ? { ptyId: initialExpandedPtyId, runId: initialSessionDetail?.runId ?? "" } : null,
  );
  const [sessionDetail, setSessionDetail] = useState<RemoteSessionPayload | null>(initialSessionDetail);

  const [launcherOpen, setLauncherOpen] = useState(initialLauncherOpen);
  const [launchWorkspaceId, setLaunchWorkspaceId] = useState("");
  const [launchWho, setLaunchWho] = useState("");
  const [launchPrompt, setLaunchPrompt] = useState("");
  const [launchModel, setLaunchModel] = useState("");
  const [launchEffort, setLaunchEffort] = useState("");
  const [launchCopy, setLaunchCopy] = useState(false);
  const [remoteDiff, setRemoteDiff] = useState<{ runId: string; data: RemoteDiffPayload | null; loading: boolean; error?: string } | null>(null);

  const [promptDraft, setPromptDraft] = useState("");
  const [needsForceSend, setNeedsForceSend] = useState(false);

  const isReadOnly = Boolean(machine.readOnly || desk?.readOnly);

  const loadDesk = useCallback(() => {
    if (strictOffline || typeof window === "undefined" || !window.vibeforge) return;
    void call("remote.desk", machine.id)
      .then((next) => setDesk(next))
      .catch(() => undefined);
  }, [machine.id, strictOffline]);

  useEffect(() => {
    if (strictOffline || typeof document === "undefined") return;
    return pollWhileShown(loadDesk, 2500);
  }, [loadDesk, strictOffline]);

  // Default launcher selections once desk loads
  useEffect(() => {
    if (!desk) return;
    if (!launchWorkspaceId && desk.workspaces.length > 0) {
      setLaunchWorkspaceId(desk.workspaces[0].id);
    }
    if (!launchWho) {
      if (desk.agents.length > 0) setLaunchWho(`agent:${desk.agents[0].id}`);
      else if (desk.engines.length > 0) setLaunchWho(`engine:${desk.engines[0].id}`);
    }
  }, [desk, launchWorkspaceId, launchWho]);

  const loadExpandedSession = useCallback(() => {
    if (!expandedTarget || strictOffline || typeof window === "undefined" || !window.vibeforge) return;
    void call("remote.session", machine.id, expandedTarget)
      .then((detail) => setSessionDetail(detail))
      .catch(() => undefined);
  }, [expandedTarget, machine.id, strictOffline]);

  useEffect(() => {
    if (!expandedTarget || strictOffline || typeof document === "undefined") {
      setSessionDetail(null);
      return;
    }
    return pollWhileShown(loadExpandedSession, 1500);
  }, [expandedTarget, loadExpandedSession, strictOffline]);

  const [sendKey, sendingKey] = useAction(
    async (ptyId: string, key: PhoneKeyName) => {
      await call("remote.sessionKey", machine.id, { ptyId, key });
      loadExpandedSession();
    },
    t("common.failed"),
  );

  const [stopSession, stoppingSession] = useAction(
    async (ptyId: string) => {
      await call("remote.sessionStop", machine.id, ptyId);
      loadExpandedSession();
      loadDesk();
    },
    t("common.failed"),
  );

  const [sendSessionPrompt, sendingPrompt] = useAction(
    async (ptyId: string, runId: string, text: string, force?: boolean) => {
      const clean = text.trim();
      if (!clean) return;
      const res = await call("remote.sessionSend", machine.id, { ptyId, runId, text: clean, force: Boolean(force) });
      if (res.working) {
        setNeedsForceSend(true);
        return;
      }
      setNeedsForceSend(false);
      setPromptDraft("");
      setExpandedTarget({ ptyId: res.ptyId, runId: res.runId });
      loadExpandedSession();
      loadDesk();
    },
    t("common.failed"),
  );

  const [launchSession, launching] = useAction(
    async (event: FormEvent) => {
      event.preventDefault();
      const prompt = launchPrompt.trim();
      if (!launchWorkspaceId || !launchWho || !prompt) return;
      const isAgent = launchWho.startsWith("agent:");
      const agentId = isAgent ? launchWho.slice(6) : "";
      const engineId = !isAgent && launchWho.startsWith("engine:") ? launchWho.slice(7) : "";
      const res = await call("remote.launch", machine.id, {
        workspaceId: launchWorkspaceId,
        agentId,
        engineId,
        prompt,
        ...(launchModel.trim() ? { model: launchModel.trim() } : {}),
        ...(launchEffort ? { effort: launchEffort } : {}),
        ...(launchCopy ? { copy: true } : {}),
      });
      setLaunchPrompt("");
      setLaunchModel("");
      setLaunchEffort("");
      setLaunchCopy(false);
      setLauncherOpen(false);
      setExpandedTarget({ ptyId: res.ptyId, runId: res.runId });
      setExpandedKey(`${res.ptyId}:${res.runId}`);
      loadDesk();
    },
    t("common.failed"),
  );

  const allWorkspacesWithSessions = useMemo(
    () => (desk?.workspaces ?? []).filter((ws) => ws.sessions.length > 0),
    [desk],
  );
  // In Streamer Mode another computer's workspaces go by number: their names stay hidden, and their
  // paths, masked, would all read the same, so the picker and the list could no longer tell them apart.
  const shownWorkspace = (id: string, name: string) => {
    if (!privacyOn) return name;
    const at = (desk?.workspaces ?? []).findIndex((ws) => ws.id === id);
    return t("remote.workspaceNumber", { n: at + 1 });
  };

  const toggleExpand = (session: DeskSession) => {
    const id = sessionIdentity(session);
    if (expandedKey === id) {
      setExpandedKey(null);
      setExpandedTarget(null);
      setSessionDetail(null);
      setNeedsForceSend(false);
      return;
    }
    setExpandedKey(id);
    setNeedsForceSend(false);
    setExpandedTarget({ ptyId: session.ptyId ?? "", runId: session.runId ?? "" });
  };

  return (
    <div className="remote-pane-scroll vstack" style={{ gap: 10 }}>
      {!isReadOnly && desk && (desk.workspaces.length > 0 || launcherOpen) && (
        <div className="remote-launcher">
          {!launcherOpen ? (
            <Button
              size="sm"
              icon={Plus}
              disabled={strictOffline || desk.workspaces.length === 0}
              onClick={() => setLauncherOpen(true)}
            >
              {t("remote.startSession")}
            </Button>
          ) : (
            <form className="remote-launch-card card vstack" style={{ gap: 8 }} onSubmit={(e) => void launchSession(e)}>
              <div className="hstack" style={{ gap: 6 }}>
                <strong className="grow" style={{ fontSize: "var(--fs-sm)" }}>
                  {t("remote.startSession")}
                </strong>
                <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} onClick={() => setLauncherOpen(false)} />
              </div>
              <Select
                aria-label={t("tasks.workspace")}
                value={launchWorkspaceId}
                onChange={(e) => setLaunchWorkspaceId(e.target.value)}
              >
                {desk.workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {shownWorkspace(ws.id, ws.name)}
                  </option>
                ))}
              </Select>
              <Select
                aria-label={t("common.engine")}
                value={launchWho}
                onChange={(e) => setLaunchWho(e.target.value)}
              >
                {desk.agents.map((ag) => (
                  <option key={`agent:${ag.id}`} value={`agent:${ag.id}`}>
                    {ag.name}
                  </option>
                ))}
                {desk.engines.map((eng) => (
                  <option key={`engine:${eng.id}`} value={`engine:${eng.id}`}>
                    {eng.label}
                  </option>
                ))}
              </Select>
              <div className="hstack" style={{ gap: 6 }}>
                <Input
                  value={launchModel}
                  onChange={(e) => setLaunchModel(e.target.value)}
                  placeholder={t("phone.modelPlaceholder")}
                  aria-label={t("phone.model")}
                />
                <Select
                  value={launchEffort}
                  onChange={(e) => setLaunchEffort(e.target.value)}
                  aria-label={t("phone.effort")}
                  style={{ width: 110, flex: "none" }}
                >
                  <option value="">{t("phone.effortDefault")}</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="max">max</option>
                </Select>
              </div>
              <label className="hstack" style={{ gap: 6, fontSize: "var(--fs-xs)", cursor: "pointer" }}>
                <input type="checkbox" checked={launchCopy} onChange={(e) => setLaunchCopy(e.target.checked)} />
                <span>{t("remote.isolatedCopy")}</span>
              </label>
              <TextArea
                rows={3}
                value={launchPrompt}
                onChange={(e) => setLaunchPrompt(e.target.value)}
                placeholder={t("remote.sendPrompt")}
              />
              <div className="hstack" style={{ justifyContent: "flex-end", gap: 6 }}>
                <Button size="sm" variant="ghost" onClick={() => setLauncherOpen(false)}>
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  icon={Play}
                  busy={launching}
                  disabled={!launchPrompt.trim() || !launchWorkspaceId || !launchWho}
                >
                  {t("common.start")}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}

      {!desk ? (
        <div className="remote-drawer-empty">
          <Spinner />
        </div>
      ) : allWorkspacesWithSessions.length === 0 ? (
        <div className="remote-drawer-empty faint">{t("remote.noSessions", { name: shownName })}</div>
      ) : (
        allWorkspacesWithSessions.map((ws) => (
          <div key={ws.id} className="remote-ws-block vstack" style={{ gap: 6 }}>
            <div className="remote-ws-head hstack" style={{ gap: 6 }}>
              <strong className={cx("truncate", privacyOn && "privacy-masked")} style={{ fontSize: "var(--fs-sm)" }}>
                {shownWorkspace(ws.id, ws.name)}
              </strong>
              <span className={cx("mono faint truncate", privacyOn && "privacy-masked")} style={{ fontSize: "var(--fs-xs)" }}>
                {privacyOn ? maskPath(ws.folder || ws.path) : ws.folder}
              </span>
            </div>

            {ws.sessions.map((session) => {
              const id = sessionIdentity(session);
              const isExpanded = expandedKey === id || (Boolean(session.ptyId) && expandedTarget?.ptyId === session.ptyId);
              const detail = isExpanded ? sessionDetail : null;
              const activePtyId = detail?.ptyId ?? session.ptyId ?? "";
              const activeRunId = detail?.runId ?? session.runId ?? "";

              return (
                <div key={id} className={cx("remote-session-card", isExpanded && "expanded")}>
                  <button
                    type="button"
                    className="remote-session-head"
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpand(session)}
                  >
                    {isExpanded ? <ChevronDown size={13} className="faint" /> : <ChevronRight size={13} className="faint" />}
                    <span className={cx("remote-dot", session.state === "done" ? "idle" : session.state)} aria-hidden />
                    <span className="vstack grow" style={{ gap: 1, minWidth: 0, textAlign: "left" }}>
                      <span className="truncate" style={{ fontWeight: 600 }}>
                        {privacyOn ? maskSecrets(session.title) : session.title}
                      </span>
                      {session.detail && (
                        <span className="faint truncate" style={{ fontSize: "var(--fs-xs)" }}>
                          {privacyOn ? maskSecrets(session.detail) : session.detail}
                        </span>
                      )}
                    </span>
                    {session.changes && <Chip>{session.changes}</Chip>}
                  </button>

                  {isExpanded && (
                    <div className="remote-session-body vstack" style={{ gap: 8 }}>
                      {activeRunId && (
                        <div className="vstack" style={{ gap: 6 }}>
                          <div className="hstack" style={{ gap: 6 }}>
                            <Button
                              size="sm"
                              variant="ghost"
                              icon={FileDiff}
                              onClick={() => {
                                if (remoteDiff?.runId === activeRunId) {
                                  setRemoteDiff(null);
                                  return;
                                }
                                setRemoteDiff({ runId: activeRunId, data: null, loading: true });
                                void call("remote.diff", machine.id, { kind: "run", id: activeRunId })
                                  .then((data) => setRemoteDiff({ runId: activeRunId, data, loading: false }))
                                  .catch((err: unknown) =>
                                    setRemoteDiff({
                                      runId: activeRunId,
                                      data: null,
                                      loading: false,
                                      error: err instanceof Error ? err.message : t("common.failed"),
                                    }),
                                  );
                              }}
                            >
                              {remoteDiff?.runId === activeRunId ? t("remote.hideDiff") : t("remote.viewDiff")}
                            </Button>
                          </div>
                          {remoteDiff?.runId === activeRunId && (
                            <pre className="remote-term-tail mono selectable" data-testid="remote-diff-view">
                              {remoteDiff.loading
                                ? t("common.loading")
                                : remoteDiff.error
                                  ? remoteDiff.error
                                  : remoteDiff.data?.patch?.trim()
                                    ? (privacyOn ? maskSecrets(remoteDiff.data.patch) : remoteDiff.data.patch)
                                    : t("phone.noDiff")}
                            </pre>
                          )}
                        </div>
                      )}
                      <pre className="remote-term-tail mono selectable">
                        {detail
                          ? (privacyOn ? maskSecrets(detail.screen) : detail.screen) || "…"
                          : "…"}
                      </pre>

                      {!isReadOnly && detail?.choices && detail.choices.length > 0 && activePtyId && (
                        <div className="remote-choices hstack wrap" style={{ gap: 5 }}>
                          {detail.choices.map((choice) => (
                            <Button
                              key={choice.key}
                              size="sm"
                              variant="primary"
                              busy={sendingKey}
                              onClick={() => void sendKey(activePtyId, choice.key)}
                            >
                              {choice.label ? `${choice.key}. ${choice.label}` : choice.key.toUpperCase()}
                            </Button>
                          ))}
                        </div>
                      )}

                      {!isReadOnly && detail?.keys && activePtyId && (
                        <div className="remote-key-strip hstack wrap" style={{ gap: 4 }}>
                          {QUICK_TERM_KEYS.map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              className="remote-key-btn mono"
                              disabled={sendingKey}
                              onClick={() => void sendKey(activePtyId, item.id)}
                            >
                              {item.label}
                            </button>
                          ))}
                          <span className="grow" />
                          {detail.stop && (
                            <Button
                              size="sm"
                              variant="danger"
                              icon={Square}
                              busy={stoppingSession}
                              onClick={() => void stopSession(activePtyId)}
                            >
                              {t("remote.stopSession")}
                            </Button>
                          )}
                        </div>
                      )}

                      {!isReadOnly && (detail ? detail.canSend : true) && (
                        <div className="vstack" style={{ gap: 6 }}>
                          {desk.nudges.length > 0 && (
                            <div className="remote-nudges hstack wrap" style={{ gap: 4 }}>
                              {desk.nudges.slice(0, 3).map((nudge) => (
                                <button
                                  key={nudge}
                                  type="button"
                                  className="remote-nudge-chip truncate"
                                  onClick={() => setPromptDraft(nudge)}
                                >
                                  {nudge}
                                </button>
                              ))}
                            </div>
                          )}
                          <form
                            className="hstack"
                            style={{ gap: 6 }}
                            onSubmit={(e) => {
                              e.preventDefault();
                              void sendSessionPrompt(activePtyId, activeRunId, promptDraft, needsForceSend);
                            }}
                          >
                            <Input
                              value={promptDraft}
                              onChange={(e) => {
                                setPromptDraft(e.target.value);
                                setNeedsForceSend(false);
                              }}
                              placeholder={t("remote.sendPrompt")}
                              disabled={sendingPrompt}
                            />
                            <Button
                              type="submit"
                              size="sm"
                              variant={needsForceSend ? "danger" : "primary"}
                              icon={Send}
                              busy={sendingPrompt}
                              disabled={!promptDraft.trim()}
                            >
                              {needsForceSend ? t("common.continue") : t("common.send")}
                            </Button>
                          </form>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))
      )}
    </div>
  );
}

function RemoteVibyPane({
  machine,
  shownName,
  privacyOn,
  strictOffline,
  attachments,
  onChangeAttachments,
  initialOrchestrator,
}: {
  machine: RemoteMachine;
  shownName: string;
  privacyOn: boolean;
  strictOffline: boolean;
  attachments: readonly string[];
  onChangeAttachments: (next: string[]) => void;
  initialOrchestrator: RemoteOrchestratorPayload | null;
}) {
  const t = useT();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [orch, setOrch] = useState<RemoteOrchestratorPayload | null>(initialOrchestrator);
  const [prompt, setPrompt] = useState("");

  const isReadOnly = Boolean(machine.readOnly);

  const loadOrch = useCallback(() => {
    if (strictOffline || typeof window === "undefined" || !window.vibeforge) return;
    void call("remote.orchestratorGet", machine.id)
      .then((next) => setOrch(next))
      .catch(() => undefined);
  }, [machine.id, strictOffline]);

  useEffect(() => {
    if (strictOffline || typeof document === "undefined") return;
    return pollWhileShown(loadOrch, 2000);
  }, [loadOrch, strictOffline]);

  const [askViby, asking] = useAction(
    async (event?: FormEvent) => {
      event?.preventDefault();
      const clean = prompt.trim();
      if (!clean && attachments.length === 0) return;
      const imgs = attachments.length > 0 ? [...attachments] : undefined;
      await call("remote.orchestratorAsk", machine.id, clean, imgs);
      setPrompt("");
      onChangeAttachments([]);
      loadOrch();
    },
    t("orch.failed"),
  );

  const [runPlan, runningPlan] = useAction(
    async (turnId: string) => {
      await call("remote.orchestratorRun", machine.id, turnId);
      loadOrch();
    },
    t("orch.failed"),
  );

  const [cancelPlan, cancellingPlan] = useAction(
    async (turnId: string) => {
      await call("remote.orchestratorCancel", machine.id, turnId);
      loadOrch();
    },
    t("orch.failed"),
  );

  const [stopThinking, stopping] = useAction(
    async () => {
      await call("remote.orchestratorStop", machine.id);
      loadOrch();
    },
    t("orch.failed"),
  );

  const [clearThread, clearing] = useAction(
    async () => {
      await call("remote.orchestratorClear", machine.id);
      loadOrch();
    },
    t("orch.failed"),
  );

  const handleAttachFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []).slice(0, MAX_REMOTE_VIBY_IMAGES - attachments.length);
    event.target.value = "";
    if (!files.length) return;
    void Promise.all(
      files.map(
        (file) =>
          new Promise<string | null>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(file);
          }),
      ),
    ).then((loaded) => {
      const valid = loaded.filter((item): item is string => Boolean(item));
      if (valid.length) onChangeAttachments([...attachments, ...valid].slice(0, MAX_REMOTE_VIBY_IMAGES));
    });
  };

  const turns = orch?.turns ?? [];

  return (
    <div className="remote-viby-pane">
      <div className="remote-viby-head hstack" style={{ gap: 6 }}>
        <span className="mono faint truncate" style={{ fontSize: "var(--fs-xs)" }}>
          {orch?.engineId || t("orch.title")}
          {orch?.running.length ? ` · ${orch.running.length} CLI` : ""}
        </span>
        <span className="grow" />
        {orch?.thinking && !isReadOnly && (
          <Button size="sm" variant="danger" icon={Square} busy={stopping} onClick={() => void stopThinking()}>
            {t("orch.stopOne")}
          </Button>
        )}
        {!isReadOnly && turns.length > 0 && (
          <Button size="sm" variant="ghost" icon={RotateCcw} busy={clearing} onClick={() => void clearThread()}>
            {t("remote.vibyClear")}
          </Button>
        )}
      </div>

      <div className="remote-viby-turns vstack" style={{ gap: 10 }}>
        {!orch ? (
          <div className="remote-drawer-empty">
            <Spinner />
          </div>
        ) : turns.length === 0 && !orch.thinking ? (
          <div className="remote-drawer-empty faint">{t("remote.vibyEmpty", { name: shownName })}</div>
        ) : (
          turns.map((turn) => {
            const isYou = turn.from === "you";
            const text = privacyOn ? maskSecrets(turn.text) : turn.text;
            const waiting = turn.plan === "waiting";
            return (
              <div key={turn.id} className={cx("remote-turn", isYou ? "you" : "viby")}>
                {text && <div className="remote-turn-text">{text}</div>}

                {turn.steps && turn.steps.length > 0 && (
                  <div className="remote-turn-steps vstack" style={{ gap: 4 }}>
                    {turn.steps.map((step) => {
                      const stepWs = step.workspaceId
                        ? (orch.workspaces.find((w) => w.id === step.workspaceId)?.name ?? step.workspaceId)
                        : "";
                      if (step.question) {
                        // It goes out in the person's name: Go is pressed knowing what was asked and what is said to it.
                        const [question, answer] = [step.question, step.prompt].map((words) => (privacyOn ? maskSecrets(words) : words));
                        // Its CLI and its workspace, whose name is masked in Streamer Mode.
                        const to = privacyOn ? step.asked.split(" · ")[0] : step.asked;
                        return (
                          <div key={step.id} className="remote-step-row vstack" style={{ gap: 4 }}>
                            <strong>{[t("orch.answer"), to].filter(Boolean).join(" · ")}</strong>
                            <dl className="orch-copy-setup">
                              <div><dt>{t("orch.answerTo")}</dt><dd>{question}</dd></div>
                              <div><dt>{t("orch.answer")}</dt><dd>{answer}</dd></div>
                            </dl>
                          </div>
                        );
                      }
                      return (
                        <div key={step.id} className="remote-step-row hstack" style={{ gap: 6 }}>
                          <span
                            className={cx(
                              "remote-dot",
                              step.state === "running"
                                ? "working"
                                : step.state === "done"
                                  ? "idle"
                                  : step.state === "failed"
                                    ? "unpaired"
                                    : "waiting",
                            )}
                            aria-hidden
                          />
                          <span className="mono truncate grow" style={{ fontSize: "var(--fs-xs)" }}>
                            {step.kind}
                            {stepWs ? ` · ${privacyOn ? maskPath(stepWs) : stepWs}` : ""}
                            {step.prompt ? `: ${privacyOn ? maskSecrets(step.prompt) : step.prompt}` : ""}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}

                {waiting && !isReadOnly && (
                  <div className="remote-plan-actions hstack" style={{ gap: 6 }}>
                    <Button
                      size="sm"
                      variant="primary"
                      icon={Play}
                      busy={runningPlan}
                      onClick={() => void runPlan(turn.id)}
                    >
                      {t("remote.vibyGo")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      busy={cancellingPlan}
                      onClick={() => void cancelPlan(turn.id)}
                    >
                      {t("remote.vibyCancel")}
                    </Button>
                  </div>
                )}
              </div>
            );
          })
        )}

        {orch?.thinking && (
          <div className="remote-viby-thinking hstack" style={{ gap: 8 }}>
            <Spinner />
            <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
              {t("remote.vibyThinking", { name: shownName })}
              {orch.activity?.label ? ` · ${privacyOn ? maskSecrets(orch.activity.label) : orch.activity.label}` : ""}
            </span>
          </div>
        )}
      </div>

      {!isReadOnly && (
        <form className="remote-viby-composer vstack" style={{ gap: 8 }} onSubmit={(e) => void askViby(e)}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={handleAttachFiles}
          />
          {attachments.length > 0 && (
            <div className="remote-viby-thumbs hstack wrap" style={{ gap: 6 }}>
              {attachments.map((src, idx) => (
                <div key={`${idx}-${src.slice(0, 24)}`} className="remote-viby-thumb">
                  <img src={src} alt="" />
                  <button
                    type="button"
                    className="remote-viby-thumb-clear"
                    aria-label={t("orch.removeImage")}
                    title={t("orch.removeImage")}
                    onClick={() => onChangeAttachments(attachments.filter((_, at) => at !== idx))}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="hstack" style={{ gap: 6, alignItems: "flex-end" }}>
            <Button
              size="sm"
              variant="ghost"
              icon={ImagePlus}
              tip={t("orch.attachImage")}
              disabled={strictOffline || attachments.length >= MAX_REMOTE_VIBY_IMAGES}
              onClick={() => fileInputRef.current?.click()}
            />
            <TextArea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={t("remote.vibyPlaceholder", { name: shownName })}
              disabled={strictOffline || asking}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void askViby();
                }
              }}
            />
            <Button
              type="submit"
              size="sm"
              variant="primary"
              icon={Send}
              busy={asking}
              disabled={strictOffline || (!prompt.trim() && attachments.length === 0)}
            >
              {t("common.send")}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
