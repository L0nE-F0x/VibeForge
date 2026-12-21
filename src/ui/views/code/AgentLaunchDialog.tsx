import { Bot, ChevronDown, ChevronRight, GitBranch, Play } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Agent, Engine, LiveSession, PaneLaunch, Workspace } from "../../../shared/api.js";
import {
  cliModes,
  effortLevels,
  launchKind,
  takesModel,
  validateLaunchConfig,
  type AgyOrchestratorConfig,
} from "../../../shared/launch-options.js";
import { call } from "../../api.js";
import { AgyOrchestratorPicker } from "../../components/AgyOrchestratorPicker.js";
import { Avatar, Button, Field, Input, Modal, Notice, Segmented, Select, TextArea, Toggle } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import type { PaneNode } from "../../pane-layout.js";
import { useAction, useNav } from "../../state.js";

function cleanPath(value: string): string {
  return value.replace(/\/+$/, "");
}

function folderAllowed(folder: string, places: readonly string[]): boolean {
  const target = cleanPath(folder);
  return places.some((place) => {
    const allowed = cleanPath(place);
    return target === allowed || target.startsWith(`${allowed}/`);
  });
}

export interface AgentLaunchRequest {
  workspace?: Workspace | null;
  agent?: Agent | null;
  engineId?: string;
  pane?: PaneNode | null;
}

export interface AgentLaunchOutcome {
  workspaceId: string;
  ptyId: string;
  runId: string | null;
  launch: PaneLaunch;
  replacedPane?: PaneNode | null;
  copy?: boolean;
}

/**
 * Shared launch dialog for starting a saved agent directly inside the Code panel (in place or in a
 * new review copy), callable from Code's empty state, toolbar, workspace menu, pane hints, and the
 * Agents panel's "Open in Code" button.
 */
export function AgentLaunchDialog({
  request,
  workspaces,
  agents,
  engines,
  live,
  onClose,
  onLaunched,
}: {
  request: AgentLaunchRequest;
  workspaces: Workspace[];
  agents: Agent[];
  engines: Engine[];
  live: LiveSession[];
  onClose: () => void;
  onLaunched: (outcome: AgentLaunchOutcome) => void;
}) {
  const t = useT();
  const { go } = useNav();
  const availableEngines = useMemo(() => engines.filter((item) => item.available), [engines]);

  const initialAgentId = request.agent?.id ?? (() => {
    if (request.workspace) {
      const allowed = agents.find((a) => folderAllowed(request.workspace!.path, a.places));
      if (allowed) return allowed.id;
    }
    return agents[0]?.id ?? "";
  })();

  const initialWorkspaceKey = (() => {
    if (request.workspace) return request.workspace.id;
    const ag = agents.find((a) => a.id === initialAgentId);
    if (ag) {
      const match = workspaces.find((ws) => folderAllowed(ws.path, ag.places));
      if (match) return match.id;
      if (ag.places[0]) return `place:${ag.places[0]}`;
    }
    return workspaces[0]?.id ?? "";
  })();

  const [agentId, setAgentId] = useState(initialAgentId);
  const [workspaceKey, setWorkspaceKey] = useState(initialWorkspaceKey);
  const [allowFolder, setAllowFolder] = useState(false);
  const [where, setWhere] = useState<"inPlace" | "copy">("inPlace");
  const [branch, setBranch] = useState("");
  const [prompt, setPrompt] = useState("");
  const [showOptions, setShowOptions] = useState(Boolean(request.engineId));
  const [engineOverride, setEngineOverride] = useState(request.engineId ?? "");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [cliMode, setCliMode] = useState("");
  const [swarm, setSwarm] = useState(false);
  const [agyOrch, setAgyOrch] = useState<AgyOrchestratorConfig | null>(request.agent?.agyOrchestrator ?? null);

  const agent = agents.find((item) => item.id === agentId) ?? null;

  useEffect(() => {
    setAllowFolder(false);
    if (!engineOverride) setAgyOrch(agent?.agyOrchestrator ?? null);
  }, [agentId, workspaceKey]);

  const isPlaceKey = workspaceKey.startsWith("place:");
  const placePath = isPlaceKey ? workspaceKey.slice("place:".length) : "";
  const selectedWorkspace = !isPlaceKey ? (workspaces.find((ws) => ws.id === workspaceKey) ?? null) : null;
  const targetPath = isPlaceKey ? placePath : (selectedWorkspace?.path ?? "");

  const allowedAgents = useMemo(
    () => (targetPath ? agents.filter((a) => folderAllowed(targetPath, a.places)) : agents),
    [agents, targetPath],
  );
  const otherAgents = useMemo(
    () => (targetPath ? agents.filter((a) => !folderAllowed(targetPath, a.places)) : []),
    [agents, targetPath],
  );

  const unaddedPlaces = useMemo(() => {
    if (!agent) return [];
    const known = new Set(workspaces.map((ws) => cleanPath(ws.path)));
    return agent.places.filter((place) => !known.has(cleanPath(place)));
  }, [agent, workspaces]);

  const folderOk = Boolean(agent && targetPath && (isPlaceKey || folderAllowed(targetPath, agent.places)));
  const needsAllow = Boolean(agent && selectedWorkspace && !folderOk);

  const running = useMemo(() => {
    if (!agent || !targetPath) return null;
    const normTarget = cleanPath(targetPath);
    return (
      live.find(
        (session) =>
          session.agentId === agent.id &&
          ((selectedWorkspace && session.workspaceId === selectedWorkspace.id) || cleanPath(session.cwd) === normTarget),
      ) ?? null
    );
  }, [agent, live, selectedWorkspace, targetPath]);

  const chosenEngineId = engineOverride || agent?.engine || availableEngines[0]?.id || "";
  const chosenEngine = engines.find((item) => item.id === chosenEngineId) ?? null;
  const isAgy = Boolean(chosenEngine && launchKind(chosenEngine) === "agy");
  const efforts = chosenEngine ? effortLevels(chosenEngine) : [];
  const modes = chosenEngine ? cliModes(chosenEngine) : [];
  const validation = chosenEngine
    ? validateLaunchConfig(chosenEngine, {
        model: model.trim() || undefined,
        effort: effort || undefined,
        cliMode: cliMode || undefined,
        agyOrchestrator: isAgy ? (agyOrch ?? undefined) : undefined,
      })
    : { ok: false as const, reason: t("agents.need.engine") };

  const canLaunch = Boolean(
    agent &&
      targetPath &&
      chosenEngine &&
      chosenEngine.available &&
      (!needsAllow || allowFolder) &&
      validation.ok,
  );

  const [submit, launching] = useAction(async () => {
    if (!agent || !targetPath || !chosenEngine) return;
    let workspaceId = selectedWorkspace?.id ?? "";
    if (isPlaceKey) {
      const added = await call("workspaces.add", placePath);
      workspaceId =
        added.workspaces.find((ws) => cleanPath(ws.path) === cleanPath(placePath))?.id ??
        added.lastWorkspaceId ??
        "";
      if (!workspaceId) throw new Error(t("code.addFailed"));
    }
    if (needsAllow && allowFolder && selectedWorkspace) {
      await call("agents.save", { ...agent, places: [...agent.places, selectedWorkspace.path] });
    }
    const cleanEngineId = engineOverride || agent.engine;
    const trimmedPrompt = prompt.trim();
    const trimmedModel = model.trim() || undefined;
    const eff = effort || undefined;
    const mode = cliMode || undefined;
    const orch = isAgy ? agyOrch : undefined;

    if (where === "copy") {
      const res = await call("code.startInCopy", {
        workspaceId,
        engineId: cleanEngineId,
        agentId: agent.id,
        branch: branch.trim() || undefined,
        prompt: trimmedPrompt || undefined,
        model: trimmedModel,
        effort: eff,
        cliMode: mode,
        agyOrchestrator: orch,
        swarm: swarm || undefined,
      });
      onLaunched({
        workspaceId: res.workspaceId,
        ptyId: res.ptyId,
        runId: res.runId,
        copy: true,
        launch: {
          type: "engine",
          engineId: chosenEngine.id,
          agentId: agent.id,
          ...(trimmedModel ? { model: trimmedModel } : {}),
          ...(eff ? { effort: eff } : {}),
          ...(mode ? { cliMode: mode } : {}),
          ...(swarm ? { swarm: true } : {}),
          ...(orch?.enabled ? { agyOrchestrator: orch } : {}),
        },
      });
      return;
    }

    const res = await call("code.engine", {
      workspaceId,
      engineId: cleanEngineId,
      agentId: agent.id,
      prompt: trimmedPrompt || undefined,
      model: trimmedModel,
      effort: eff,
      cliMode: mode,
      agyOrchestrator: orch,
      swarm: swarm || undefined,
    });
    onLaunched({
      workspaceId,
      ptyId: res.ptyId,
      runId: res.runId,
      replacedPane: request.pane ?? null,
      launch: {
        type: "engine",
        engineId: chosenEngine.id,
        agentId: agent.id,
        ...(trimmedModel ? { model: trimmedModel } : {}),
        ...(eff ? { effort: eff } : {}),
        ...(mode ? { cliMode: mode } : {}),
        ...(swarm ? { swarm: true } : {}),
        ...(orch?.enabled ? { agyOrchestrator: orch } : {}),
      },
    });
  }, t("code.startFailed"));

  return (
    <Modal
      title={t("code.agentLaunch.title")}
      icon={Bot}
      wide
      onClose={onClose}
      footer={
        <>
          <span className="faint grow">
            {!validation.ok && chosenEngine ? validation.reason : needsAllow && !allowFolder ? t("code.agentLaunch.needAllow") : ""}
          </span>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" icon={Play} busy={launching} disabled={!canLaunch} onClick={() => void submit()}>
            {where === "copy" ? t("code.agentLaunch.startCopy") : t("code.agentLaunch.start")}
          </Button>
        </>
      }
    >
      <div className="form-grid">
        <Field label={t("code.agentLaunch.agent")}>
          <Select value={agentId} onChange={(event) => setAgentId(event.target.value)} data-testid="agent-launch-agent">
            {allowedAgents.length > 0 && (
              <optgroup label={t("code.agentLaunch.allowedGroup")}>
                {allowedAgents.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </optgroup>
            )}
            {otherAgents.length > 0 && (
              <optgroup label={t("code.agentLaunch.otherGroup")}>
                {otherAgents.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
        </Field>
        <Field label={t("code.agentLaunch.workspace")}>
          <Select value={workspaceKey} onChange={(event) => setWorkspaceKey(event.target.value)} data-testid="agent-launch-workspace">
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.name}
              </option>
            ))}
            {unaddedPlaces.length > 0 && (
              <optgroup label={t("code.agentLaunch.agentFolders")}>
                {unaddedPlaces.map((place) => (
                  <option key={place} value={`place:${place}`}>
                    {place}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
        </Field>
      </div>

      {agent && (
        <div className="hstack" style={{ gap: 8 }}>
          <Avatar name={agent.name} />
          <div className="vstack grow" style={{ gap: 1 }}>
            <strong>{agent.name}</strong>
            <span className="faint truncate">{agent.goodAt || chosenEngine?.label || agent.engine}</span>
          </div>
        </div>
      )}

      {needsAllow && agent && selectedWorkspace && (
        <Notice tone="warn">
          <div className="vstack" style={{ gap: 8 }}>
            <span>{t("code.agentLaunch.notAllowed", { agent: agent.name, workspace: selectedWorkspace.name })}</span>
            <Toggle
              checked={allowFolder}
              onChange={setAllowFolder}
              label={t("code.agentLaunch.allowCheckbox", { agent: agent.name, workspace: selectedWorkspace.name })}
            />
          </div>
        </Notice>
      )}

      {running && agent && (
        <Notice tone="accent">
          <div className="hstack wrap" style={{ gap: 8 }}>
            <span className="grow">{t("code.agentLaunch.alreadyRunning", { agent: agent.name })}</span>
            <Button
              size="sm"
              onClick={() => {
                onClose();
                go({ view: "code", workspaceId: running.workspaceId ?? selectedWorkspace?.id, ptyId: running.ptyId });
              }}
            >
              {t("code.agentLaunch.focusRunning")}
            </Button>
          </div>
        </Notice>
      )}

      <Field label={t("code.agentLaunch.where")}>
        <Segmented
          value={where}
          onChange={setWhere}
          options={[
            { value: "inPlace", label: t("code.agentLaunch.inPlace") },
            { value: "copy", label: t("code.agentLaunch.newCopy"), icon: GitBranch },
          ]}
        />
      </Field>

      {where === "copy" && (
        <Field label={t("code.agentLaunch.branch")} hint={t("code.agentLaunch.branchHint")}>
          <Input value={branch} placeholder={agent ? agent.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : "agent"} onChange={(event) => setBranch(event.target.value)} />
        </Field>
      )}

      <Field label={t("code.agentLaunch.prompt")} hint={t("code.agentLaunch.promptHint")}>
        <TextArea value={prompt} placeholder={t("code.agentLaunch.promptPlaceholder")} style={{ minHeight: 88 }} onChange={(event) => setPrompt(event.target.value)} />
      </Field>

      <div className="vstack" style={{ gap: 8 }}>
        <Button size="sm" variant="ghost" icon={showOptions ? ChevronDown : ChevronRight} onClick={() => setShowOptions((prev) => !prev)}>
          {t("code.agentLaunch.options")}
        </Button>
        {showOptions && (
          <div className="card vstack" style={{ gap: 10 }}>
            <div className="form-grid">
              <Field label={t("common.engine")}>
                <Select value={engineOverride} onChange={(event) => setEngineOverride(event.target.value)} data-testid="agent-launch-engine">
                  <option value="">{t("code.agentLaunch.defaultEngine", { engine: engines.find((e) => e.id === agent?.engine)?.label ?? agent?.engine ?? "" })}</option>
                  {availableEngines.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </Select>
              </Field>
              {chosenEngine && takesModel(chosenEngine) && (
                <Field label={t("agy.orch.model")}>
                  <Input value={model} placeholder={t("code.agentLaunch.modelDefault")} onChange={(event) => setModel(event.target.value)} />
                </Field>
              )}
            </div>
            {(efforts.length > 0 || modes.length > 0) && (
              <div className="form-grid">
                {efforts.length > 0 && (
                  <Field label={t("agy.orch.effort")}>
                    <Select value={effort} onChange={(event) => setEffort(event.target.value)}>
                      <option value="">{t("agy.orch.effortDefault")}</option>
                      {efforts.map((level) => (
                        <option key={level} value={level}>
                          {level}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
                {modes.length > 0 && (
                  <Field label={t("code.agentLaunch.mode")}>
                    <Select value={cliMode} onChange={(event) => setCliMode(event.target.value)}>
                      <option value="">{t("code.agentLaunch.modeDefault")}</option>
                      {modes.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </Select>
                  </Field>
                )}
              </div>
            )}
            {isAgy && chosenEngine && (
              <AgyOrchestratorPicker
                variant="form"
                engine={chosenEngine}
                value={agyOrch}
                onChange={setAgyOrch}
                testId="agent-launch-agy-orch"
              />
            )}
            <Toggle checked={swarm} onChange={setSwarm} label={t("code.agentLaunch.swarm")} />
          </div>
        )}
      </div>
    </Modal>
  );
}
