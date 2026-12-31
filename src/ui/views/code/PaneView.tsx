import { Bot, GripVertical, Maximize2, Minimize2, Play, RotateCcw, TerminalSquare, X } from "lucide-react";
import { memo, useRef, useState } from "react";
import type { Agent, Engine, PaneLaunch, ResolvedTerminalFile, TalkState, Workspace } from "../../../shared/api.js";
import { call } from "../../api.js";
import { formatAgyOrchestratorSummary, launchKind, type AgyOrchestratorConfig } from "../../../shared/launch-options.js";
import { AgyOrchestratorPicker } from "../../components/AgyOrchestratorPicker.js";
import { SwarmChip, SwarmStage } from "../../components/Swarm.js";
import { LiveTerminal, type TerminalHandle } from "../../components/Terminal.js";
import { TalkButton, TalkChip, type TalkTarget } from "../../components/TalkMenu.js";
import { tipProps } from "../../components/Tooltip.js";
import { Avatar, Button } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import type { DropZone, PaneNode } from "../../pane-layout.js";
import { usePrivacy } from "../../privacy.js";
import { cliCommand, isTyping, showShellHint } from "../../first-run.js";
import { shortcutKeys } from "../../shortcuts.js";
import type { Runtime } from "./useWorkspacePanes.js";

const PANE_MIME = "application/x-vibeforge-pane";

function zoneFor(event: React.DragEvent<HTMLElement>): DropZone {
  const rect = event.currentTarget.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  const edges: Array<[DropZone, number]> = [
    ["left", x],
    ["right", 1 - x],
    ["top", y],
    ["bottom", 1 - y],
  ];
  const [zone, distance] = edges.sort((a, b) => a[1] - b[1])[0];
  return distance < 0.28 ? zone : "center";
}

/**
 * What a pane can ask of Code. One object for every pane that never changes, whose members run
 * the latest render's code, so a pane only draws again when something it shows has changed.
 */
export interface PaneActions {
  focus: (workspace: Workspace, pane: PaneNode) => void;
  register: (paneId: string, handle: TerminalHandle | null) => void;
  exited: (paneId: string, text: string) => void;
  start: (workspace: Workspace, pane: PaneNode, launch: PaneLaunch, continueSession?: boolean) => void;
  close: (workspace: Workspace, pane: PaneNode) => void;
  review: (runId: string) => void;
  drag: (paneId: string | null, workspaceId?: string) => void;
  drop: (workspace: Workspace, pane: PaneNode, sourceId: string, zone: DropZone) => void;
  zoom: (workspace: Workspace, pane: PaneNode) => void;
  openLink: (workspace: Workspace, url: string) => void;
  previewFile?: (workspace: Workspace, file: ResolvedTerminalFile) => void;
  revealFile?: (workspace: Workspace, filePath: string) => void;
  draft: (toPty: string) => void;
  newReviewer: (workspace: Workspace, pane: PaneNode, engineId: string) => Promise<string | null>;
  /** The person typed into a fresh shell, or started a CLI from its hint: the hint goes. */
  typed: (paneId: string) => void;
  /** Reopen, in this pane's shell, the session a close cut off here. */
  reopen: (workspace: Workspace, pane: PaneNode) => void;
  /** Stop offering that session. */
  letGo: (paneId: string) => void;
  /** Open the saved-agent launch dialog for this workspace/pane. */
  startAgent?: (workspace: Workspace, pane: PaneNode) => void;
  /** Move an outdated idle Code pane onto its provider's active account. */
  handoffAccount?: (ptyId: string) => void;
}

interface PaneProps {
  workspace: Workspace;
  pane: PaneNode;
  agent?: Agent | null;
  hasAgents?: boolean;
  runtime: Runtime | undefined;
  /** The run this pane is recording, if any. */
  runId: string | null;
  /** What a shell is running in its foreground, when it isn't at its prompt. */
  program: string | null;
  /** Live working directory of this pane's shell/CLI for resolving relative file links. */
  cwd?: string;
  /** Its CLI went quiet out of sight and waits for you, or a message to it does. */
  needsYou: boolean;
  /** The other coding CLIs working in the same folder. */
  alsoHere: string[];
  /** Messages with other CLIs, while there are any. */
  talk: TalkState | null;
  /** The other coding CLIs this one can send to; empty when it isn't one, or talking is off. */
  talkTargets: TalkTarget[];
  /** The CLIs that could be started beside this one to review it. */
  reviewEngines: Engine[];
  engines: Engine[];
  /** Multi-account badge when this pane's provider has 2+ accounts configured. */
  accountLabel?: string | null;
  /** True when this live pane is still running on a previously active account. */
  accountOutdated?: boolean;
  /** Active account label shown in the one-click Move tooltip when `accountOutdated`. */
  accountActiveLabel?: string | null;
  active: boolean;
  focused: boolean;
  canZoom: boolean;
  canMove: boolean;
  dragging: string | null;
  zoomed: boolean;
  /** Which shell this is in the workspace, when there is more than one. */
  shellNumber?: number | null;
  actions: PaneActions;
}

/** The same value, or arrays of the same values (objects in them compared one level down). */
function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((item, index) => Object.is(item, b[index]) || sameFields(item, b[index]));
}

function sameFields(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** Lists made afresh each render (who else is here, where it can send) count as unchanged when they hold the same. */
export function samePaneProps(prev: PaneProps, next: PaneProps): boolean {
  const keys = Object.keys(next) as Array<keyof PaneProps>;
  return keys.length === Object.keys(prev).length && keys.every((key) => sameValue(prev[key], next[key]));
}

export const PaneView = memo(function PaneView({
  workspace,
  pane,
  agent,
  hasAgents,
  runtime,
  runId,
  program,
  cwd,
  needsYou,
  alsoHere,
  talk,
  talkTargets,
  reviewEngines,
  engines,
  accountLabel,
  accountOutdated,
  accountActiveLabel,
  active,
  focused,
  canZoom,
  canMove,
  dragging,
  zoomed,
  shellNumber,
  actions,
}: PaneProps) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const state = runtime?.state ?? "idle";
  const [zone, setZone] = useState<DropZone | null>(null);
  const [agyOrchChoice, setAgyOrchChoice] = useState<AgyOrchestratorConfig | null>(null);
  const terminalRef = useRef<TerminalHandle | null>(null);
  const engine = pane.launch.type === "engine" ? engines.find((item) => item.id === (pane.launch as { engineId: string }).engineId) : null;
  const activeAgySummary = pane.launch.type === "engine" ? formatAgyOrchestratorSummary(pane.launch.agyOrchestrator) : "";
  const isLocalPane = Boolean(engine?.local || (pane.launch.type === "engine" && (pane.launch as { engineId: string }).engineId === "local"));
  const engineName = pane.launch.type === "engine" ? (engine?.label ?? pane.launch.engineId) : "";
  const title = pane.launch.type === "shell" ? `${t("common.shell")}${shellNumber ? ` ${shellNumber}` : ""}` : (agent?.name ?? engineName);
  const paneEffort = pane.launch.type === "engine" ? pane.launch.effort : undefined;
  const paneCliMode = pane.launch.type === "engine" ? pane.launch.cliMode : undefined;
  const paneSwarm = pane.launch.type === "engine" && Boolean(pane.launch.swarm);
  const normRoot = workspace.path.replace(/\/+$/, "");
  const normCwd = (cwd ?? "").replace(/\/+$/, "");
  const relSubfolder =
    state === "live" && normCwd && normRoot && normCwd !== normRoot && normCwd.startsWith(`${normRoot}/`)
      ? normCwd.slice(normRoot.length + 1)
      : "";
  // A shell running something shows that instead: `claude` typed at the prompt reads "Claude Code".
  const shown = state === "live" && program && !agent ? program : title;
  const onFocus = () => actions.focus(workspace, pane);
  const onStart = (launch: PaneLaunch, continueSession?: boolean) => actions.start(workspace, pane, launch, continueSession);
  const onClose = () => actions.close(workspace, pane);
  const onZoom = () => actions.zoom(workspace, pane);
  // The CLI VibeForge's last close cut off here, while picking it back up is offered.
  const cutOff = runtime?.cutOff ?? null;
  const cutOffLabel = cutOff ? (engines.find((item) => item.id === cutOff.engine)?.label ?? cutOff.engine) : "";
  // A CLI is being recorded while it runs: one this pane started, or one typed into its shell.
  const recording = state === "live" && Boolean(runId) && (pane.launch.type === "engine" || Boolean(program));
  const hint = showShellHint({ shell: pane.launch.type === "shell", fresh: Boolean(runtime?.fresh), live: state === "live", program });
  const found = hint ? engines.filter((item) => item.available) : [];
  const startFromHint = (item: Engine) => {
    const isAgy = launchKind(item) === "agy";
    if (item.local || (isAgy && agyOrchChoice?.enabled)) {
      onStart({ type: "engine", engineId: item.id, ...(isAgy && agyOrchChoice?.enabled ? { agyOrchestrator: agyOrchChoice } : {}) });
      terminalRef.current?.focus();
      return;
    }
    const ptyId = runtime?.ptyId;
    if (!ptyId) return;
    actions.typed(pane.id);
    void call("pty.send", ptyId, cliCommand(item)).catch(() => undefined);
    terminalRef.current?.focus();
  };

  return (
    <div className={`pane${focused ? " focused" : ""}${zoomed ? " is-zoomed" : ""}${dragging === pane.id ? " is-dragging" : ""}`} data-pane={pane.id} onMouseDown={onFocus}>
      <div
        className={`pane-head${canMove ? " can-move" : ""}${needsYou ? " needs-you" : ""}`}
        draggable={canMove}
        // A menu opened from the header is part of it to React, not on screen: what happens in there isn't the header's.
        onDragStart={(event) => {
          if (!event.currentTarget.contains(event.target as Node)) return;
          event.dataTransfer.setData(PANE_MIME, pane.id);
          event.dataTransfer.effectAllowed = "move";
          actions.drag(pane.id, workspace.id);
        }}
        onDragEnd={() => actions.drag(null)}
        onDoubleClick={(event) => {
          if (!event.currentTarget.contains(event.target as Node) || (event.target as HTMLElement).closest("button") || !(canZoom || zoomed)) return;
          onZoom();
        }}
      >
        {canMove && (
          <span className="pane-grip" {...tipProps(t("pane.drag"))}>
            <GripVertical size={13} />
          </span>
        )}
        {state === "live" ? (
          <span className="dot running" role="img" aria-label={t("pane.running")} {...tipProps(t("pane.running"))} />
        ) : state === "exited" ? (
          <span className="dot stopped" role="img" aria-label={t("pane.exited")} {...tipProps(t("pane.exited"))} />
        ) : (
          <span className="dot" role="img" aria-label={t("pane.idle")} {...tipProps(t("pane.idle"))} />
        )}
        {agent && (
          <span className="pane-avatar" aria-hidden>
            <Avatar name={agent.name} />
          </span>
        )}
        <span className="pane-title truncate" {...tipProps(shown === title ? "" : `${shown} · ${title}`)}>
          {shown}
        </span>
        {agent && engineName && <span className="chip truncate">{engineName}</span>}
        {accountLabel &&
          (accountOutdated && state === "live" && runtime?.ptyId && actions.handoffAccount ? (
            <button
              type="button"
              className="chip account-chip is-outdated"
              onClick={() => actions.handoffAccount?.(runtime.ptyId!)}
              {...tipProps(t("accounts.movePaneTip", { current: accountLabel, active: accountActiveLabel ?? "" }))}
            >
              {accountLabel} → {accountActiveLabel}
            </button>
          ) : (
            <span className="chip account-chip" {...tipProps(t("accounts.paneChipTip", { label: accountLabel }))}>
              {accountLabel}
            </span>
          ))}
        {isLocalPane && <span className="chip accent">{t("pane.local")}</span>}
        {paneEffort && <span className="chip">{paneEffort}</span>}
        {paneCliMode && <span className="chip">{paneCliMode}</span>}
        {paneSwarm && <span className="chip accent">{t("code.agentLaunch.swarmShort")}</span>}
        {activeAgySummary && (
          <span className="chip accent truncate" {...tipProps(activeAgySummary)}>
            <span className="truncate">{activeAgySummary}</span>
          </span>
        )}
        {shown !== title && <span className="pane-sub pane-name truncate">{title}</span>}
        {relSubfolder && (
          <span
            className={`pane-sub mono truncate${privacyOn ? " privacy-masked" : ""}`}
            data-testid="pane-subfolder"
            {...tipProps(privacyOn ? t("privacy.hiddenPath") : relSubfolder)}
          >
            {privacyOn ? "•••" : relSubfolder}
          </span>
        )}
        {alsoHere.length > 0 && (
          <span className="pane-sub truncate" {...tipProps(t("occupancy.paneTip"))}>
            {t("occupancy.alsoHere", { names: alsoHere.join(", ") })}
          </span>
        )}
        {runId && recording ? (
          <button type="button" className="pane-run-link is-recording" aria-label={t("first.recording")} onClick={() => actions.review(runId)} {...tipProps(t("first.recordingTip"))}>
            <span className="rec-dot" aria-hidden />
            <span className="truncate">{t("first.recording")}</span>
          </button>
        ) : runId ? (
          <button type="button" className="pane-run-link" onClick={() => actions.review(runId)} {...tipProps(t("pane.openRun"))}>
            {t("pane.run")}
          </button>
        ) : null}
        {zoomed && <span className="chip accent">{t("pane.maximized")}</span>}
        {state === "live" && runtime?.ptyId && <SwarmChip ptyId={runtime.ptyId} />}
        {runtime?.ptyId && <TalkChip ptyId={runtime.ptyId} talk={talk} focusBack={() => terminalRef.current?.focus()} />}
        <span className="grow" />
        <div className="pane-actions">
          {state === "live" && runtime?.ptyId && (
            <TalkButton
              ptyId={runtime.ptyId}
              targets={talkTargets}
              engines={reviewEngines}
              selection={() => terminalRef.current?.selection() ?? ""}
              onDraft={actions.draft}
              onNewReviewer={(engineId) => actions.newReviewer(workspace, pane, engineId)}
            />
          )}
          {(canZoom || zoomed) && (
            <Button size="sm" variant="ghost" icon={zoomed ? Minimize2 : Maximize2} tip={zoomed ? t("pane.restore") : t("pane.maximize")} kbd={shortcutKeys("code.maximize")} onClick={onZoom} />
          )}
          <Button size="sm" variant="ghost" icon={X} tip={t("pane.close")} kbd={shortcutKeys("code.close")} onClick={onClose} />
        </div>
      </div>
      {dragging && dragging !== pane.id && (
        <div
          className="pane-drop"
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes(PANE_MIME)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            const next = zoneFor(event);
            setZone((prev) => (prev === next ? prev : next));
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setZone(null);
          }}
          onDrop={(event) => {
            event.preventDefault();
            const source = event.dataTransfer.getData(PANE_MIME);
            const where = zone ?? "center";
            setZone(null);
            if (source) actions.drop(workspace, pane, source, where);
          }}
        >
          {zone && (
            <div className={`drop-zone zone-${zone}`}>
              <span>{zone === "center" ? t("pane.swap") : t(`pane.dock.${zone}`)}</span>
            </div>
          )}
        </div>
      )}
      {runtime?.ptyId && state !== "idle" ? (
        <>
          {cutOff && state === "live" && !program && (
            <div className="pane-hint">
              <span className="pane-hint-text">{t("pane.cutOff", { title: cutOffLabel })}</span>
              <Button size="sm" variant="primary" icon={RotateCcw} tip={cutOff.exact ? t("pane.cutOffExact") : t("pane.cutOffLatest")} onClick={() => actions.reopen(workspace, pane)}>
                {t("pane.continueSession")}
              </Button>
              <Button size="sm" variant="ghost" icon={X} tip={t("pane.cutOffLetGo")} onClick={() => actions.letGo(pane.id)} />
            </div>
          )}
          {hint && !cutOff && (
            <div className="pane-hint">
              <span className="pane-hint-text">{found.length ? t("first.hint.pick") : t("first.hint.none")}</span>
              {found.map((item) => (
                <span key={item.id} className="hstack wrap" style={{ gap: 4 }}>
                  <Button size="sm" icon={Play} tip={item.local ? t("code.startEngine", { engine: item.label }) : t("first.hint.tip", { command: cliCommand(item) })} onClick={() => startFromHint(item)}>
                    {item.label}
                  </Button>
                  {launchKind(item) === "agy" && (
                    <AgyOrchestratorPicker
                      variant="compact"
                      engine={item}
                      value={agyOrchChoice}
                      onChange={setAgyOrchChoice}
                      testId={`pane-agy-orch-${pane.id}`}
                    />
                  )}
                </span>
              ))}
              {hasAgents && actions.startAgent && (
                <Button size="sm" variant="ghost" icon={Bot} onClick={() => actions.startAgent?.(workspace, pane)}>
                  {t("code.startWithAgent")}
                </Button>
              )}
            </div>
          )}
          <SwarmStage ptyId={runtime.ptyId}>
            <LiveTerminal
              key={runtime.ptyId}
              ref={(handle) => {
                terminalRef.current = handle;
                actions.register(pane.id, handle);
              }}
              ptyId={runtime.ptyId}
              cwd={cwd || workspace.path}
              workspaceRoot={workspace.path}
              active={active}
              autoFocus={focused}
              onFocus={onFocus}
              onLink={(url) => actions.openLink(workspace, url)}
              onPreviewFile={actions.previewFile ? (file) => actions.previewFile?.(workspace, file) : undefined}
              onRevealFile={actions.revealFile ? (filePath) => actions.revealFile?.(workspace, filePath) : undefined}
              onInput={(data) => {
                if (runtime?.fresh && isTyping(data)) actions.typed(pane.id);
              }}
              onExit={(info) => actions.exited(pane.id, info.signal ? t("pane.exitSignal", { signal: info.signal }) : t("pane.exitCode", { code: info.exitCode ?? "?" }))}
            />
          </SwarmStage>
          {state === "exited" && (
            <div className="pane-exit">
              <span className="grow truncate">
                {title} {runtime.exitText}
              </span>
              {pane.launch.type === "engine" && engine?.continueArgs?.length ? (
                <Button size="sm" icon={RotateCcw} onClick={() => onStart(pane.launch, true)}>
                  {t("common.continue")}
                </Button>
              ) : null}
              <Button size="sm" icon={Play} onClick={() => onStart(pane.launch)}>
                {t("common.restart")}
              </Button>
              <Button size="sm" variant="ghost" icon={X} onClick={onClose}>
                {t("common.close")}
              </Button>
            </div>
          )}
        </>
      ) : (
        <div className="pane-idle">
          {state === "starting" ? (
            <span className="hstack">
              <span className="spinner" /> {t("pane.starting", { title })}
            </span>
          ) : pane.launch.type === "engine" ? (
            <>
              <span>
                {cutOff ? t("pane.cutOff", { title }) : t("pane.lastTime", { title })}
                {engine && !engine.available ? ` ${t("pane.notOnPath")}` : ""}
              </span>
              <div className="launchers">
                {engine?.continueArgs?.length || cutOff?.exact ? (
                  <Button
                    variant="primary"
                    icon={RotateCcw}
                    disabled={!engine?.available}
                    tip={cutOff ? (cutOff.exact ? t("pane.cutOffExact") : t("pane.cutOffLatest")) : undefined}
                    onClick={() => onStart(pane.launch, true)}
                  >
                    {t("pane.continueSession")}
                  </Button>
                ) : null}
                <Button icon={Play} disabled={!engine?.available} onClick={() => onStart(pane.launch)}>
                  {t("pane.startEngine", { title })}
                </Button>
                <Button icon={TerminalSquare} onClick={() => onStart({ type: "shell" })}>
                  {t("pane.shellInstead")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <span>{t("pane.nothing")}</span>
              <div className="launchers">
                <Button variant="primary" icon={TerminalSquare} onClick={() => onStart({ type: "shell" })}>
                  {t("code.newTerminal")}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}, samePaneProps);
