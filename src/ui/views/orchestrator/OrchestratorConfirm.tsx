import { AlertTriangle, GitBranch, Network, Pencil, Play, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { Engine, OrchestratorStep, OrchestratorTurn, StepIssue, StepPatch } from "../../../shared/api.js";
import {
  computerTargetId,
  describeComputerStep,
  isReadOnlyComputerAction,
  normalizeComputerAction,
  parseComputerCoordinates,
  parseComputerDrag,
  parseComputerLabel,
  parseComputerSurface,
  type ComputerSurface,
} from "../../../shared/computer-use.js";
import { cleanModel, formatAgyOrchestratorSummary, launchKind, type PlannerModel, startEffort, startEfforts, takesModel } from "../../../shared/launch-options.js";
import { AgyOrchestratorPicker } from "../../components/AgyOrchestratorPicker.js";
import { copySetupChange, type CopySetupChange } from "../../../shared/copy-setup.js";
import { isAnswerStep } from "../../../shared/orchestrator-actions.js";
import {
  classifyStepRisk,
  keySequenceFor,
  KNOWN_MODELS,
  parseOptions,
  plannedId,
  stepIssue,
  stepValidationError,
  withModels,
  withPlannedWorkspaces,
  type PlanContext,
  type SettingsDetail,
} from "../../../shared/orchestrator.js";
import { localStamp } from "../../../shared/reminders.js";
import { allowedBy, allowOption, WATCH_EXTRAS, type WatchExtra } from "../../../shared/watch.js";
import { call, useEngines, useLive, useOrchestrator, useWorkspaces } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Chip, Select } from "../../components/ui.js";
import { useT, type Key } from "../../i18n/index.js";
import { usePrivacy, useShownBranch, useShownPath, useShownText } from "../../privacy.js";
import { useAction } from "../../state.js";
import { hasMessageWords, issueKey, otherStepKey, reminderTimes, sessionLabel, shortBranch, tellWhen, usePlanContext, watchStepText } from "./shared.js";

const SURFACE_BADGE: Record<ComputerSurface, string> = {
  desktop: "Desktop",
  browser: "Browser",
  app: "App",
};

/** Whether a pending step warrants caution/warning styling on the confirmation card. */
export function isCautionStep(step: OrchestratorStep, context: PlanContext | null = null): boolean {
  if (classifyStepRisk(step, context).risk === "high") return true;
  if (step.kind === "discard" || step.kind === "stop" || step.kind === "shell" || step.kind === "adopt" || step.kind === "command") return true;
  if (step.kind === "web" && step.action === "fetch") return true;
  if (step.kind === "computer") {
    const action = normalizeComputerAction(step.action || step.prompt);
    return !isReadOnlyComputerAction(action);
  }
  return false;
}

export function WaitingConfirm({ turn, callOn }: { turn: OrchestratorTurn; callOn: boolean }) {
  const t = useT();
  const steps = turn.steps ?? [];
  const { context: here, ready } = usePlanContext();
  const context = useMemo(() => withPlannedWorkspaces(here, steps), [here, steps]);
  const [run, running] = useAction(async () => call("orchestrator.run", turn.id), t("orch.failed"));
  const [cancel] = useAction(async () => call("orchestrator.cancel", turn.id), t("orch.failed"));
  const blocked = ready ? steps.filter((step) => stepIssue(step, context)).length : 0;
  // A warning beside a direct input does not make the whole plan high risk.
  const hasHighRisk = useMemo(() => steps.some((step) => classifyStepRisk(step, ready ? context : null).risk === "high"), [steps, ready, context]);
  // A step aimed at one of VibeForge's own controls is said plainly: it won't be pressed, not merely "high risk".
  const offLimits = steps.some((step) => step.offLimits);
  const [editing, setEditing] = useState(false);
  const showEditor = editing || blocked > 0;

  return (
    <div className="viby-confirm">
      {(turn.fromReading || hasHighRisk || offLimits) && (
        <div className="viby-confirm-foot" style={{ borderTop: 0, borderBottom: "1px solid var(--line)" }}>
          <AlertTriangle size={13} className="orch-warn" style={{ flex: "none" }} />
          <span className="orch-warn grow">{turn.fromReading ? t("core.orchConfirmedRead") : offLimits ? t("core.computerOffLimits") : t("orch.riskHighTitle")}</span>
        </div>
      )}
      {!showEditor ? (
        <div className="viby-confirm-summary">
          {steps.map((step) => (
            <PendingStepSummary key={step.id} step={step} context={ready ? context : null} />
          ))}
        </div>
      ) : (
        <div className="viby-confirm-editor">
          {steps.map((step) => (
            <EditableStepRow key={step.id} turnId={turn.id} step={step} plan={steps} context={ready ? context : null} issue={ready ? stepIssue(step, context) : null} />
          ))}
        </div>
      )}
      <div className="viby-confirm-foot">
        {blocked > 0 && blocked < steps.length && <span className="orch-warn grow">{t.count("orch.skipNote", blocked)}</span>}
        {blocked === steps.length && <span className="orch-issue grow">{t("orch.fixFirst")}</span>}
        {blocked === 0 && (
          <span className="faint small grow">{callOn ? t("call.waitingGo") : ""}</span>
        )}
        {blocked === 0 && (
          <Button size="sm" variant="ghost" icon={Pencil} pressed={editing} onClick={() => setEditing((open) => !open)}>
            {t("orch.editSteps")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => void cancel()}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" variant="primary" icon={Play} busy={running} disabled={!ready || blocked === steps.length} onClick={() => void run()}>
          {t("orch.go")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Structured inline preview rows for computer, shell, key, tell, and web steps so exact payloads
 * are visible before Go. `withPrompt` false omits the editable prompt/key/window value already
 * shown inside `PromptBox` while keeping target and flag rows visible.
 */
export function StepPreviewLines({ step, context = null, withPrompt = true }: { step: OrchestratorStep; context?: PlanContext | null; withPrompt?: boolean }) {
  const t = useT();
  const shownText = useShownText();
  const rows: Array<{ key: string; label: string; value: string; mono: boolean }> = [];

  if (step.kind === "computer") {
    const action = normalizeComputerAction(step.action || step.prompt);
    const id = computerTargetId(step.target);
    const parsedLabel = parseComputerLabel(step.target, step.options);
    const drag = action === "drag" ? parseComputerDrag(step.target || step.prompt) : null;
    const coords = !drag ? parseComputerCoordinates(step.target || step.prompt) : null;

    if (drag) {
      rows.push({ key: "drag", label: "Target", value: `(${drag.fromX}, ${drag.fromY}) → (${drag.toX}, ${drag.toY})`, mono: true });
    } else if (id !== null) {
      rows.push({ key: "id", label: "Target", value: `[#${id}]`, mono: true });
    } else if (parsedLabel) {
      const extras = [
        parsedLabel.nth !== undefined ? `#${parsedLabel.nth}` : "",
        parsedLabel.near ? `near ${parsedLabel.near}` : "",
        parsedLabel.pos ? parsedLabel.pos : "",
      ]
        .filter(Boolean)
        .join(" · ");
      rows.push({ key: "label", label: "Target", value: extras ? `“${parsedLabel.label}” (${extras})` : `“${parsedLabel.label}”`, mono: false });
    } else if (coords) {
      rows.push({ key: "coords", label: "Target", value: `(${coords.x}, ${coords.y})`, mono: true });
    } else if (
      (action === "focus-window" && withPrompt) ||
      action === "close-window" ||
      action === "move-window-workspace" ||
      action === "toggle-fullscreen"
    ) {
      const win = (step.target || step.prompt || "").trim();
      if (win) rows.push({ key: "window", label: "Target", value: win, mono: false });
    }

    if (action === "type") {
      // Never truncate desktop text input on the confirmation card.
      if (withPrompt && step.prompt) rows.push({ key: "type", label: t("orch.prompt"), value: step.prompt, mono: true });
      const opts = parseOptions(step.options);
      const flags = [opts.bool("clear") ? "clear=true" : "", opts.bool("submit") ? "submit=true" : ""].filter(Boolean);
      if (flags.length) rows.push({ key: "opts", label: t("orch.detail.args"), value: flags.join(", "), mono: true });
    } else if (action === "key") {
      const combo = (step.prompt || step.target || "").trim();
      if (withPrompt && combo) rows.push({ key: "key", label: t("orch.key"), value: combo, mono: true });
    } else if (action === "scroll") {
      const dir = (step.prompt || step.target || "").trim();
      if (dir) rows.push({ key: "scroll", label: "Scroll", value: dir, mono: true });
    } else if (action === "move-window-workspace") {
      const ws = (step.prompt || parseOptions(step.options).str("workspace") || "").trim();
      if (ws) rows.push({ key: "ws", label: t("orch.workspace"), value: ws, mono: true });
    } else if (action === "wait") {
      const dur = (step.prompt || step.target || "500ms").trim();
      if (dur) rows.push({ key: "wait", label: "Wait", value: dur, mono: true });
    }
  } else if (step.kind === "shell" || step.kind === "command") {
    if (step.prompt.trim()) rows.push({ key: "cmd", label: t("orch.detail.command"), value: step.prompt, mono: true });
    if (step.kind === "command" && step.folder?.trim()) rows.push({ key: "cwd", label: t("orch.workspace"), value: step.folder, mono: true });
  } else if (step.kind === "adopt") {
    if (step.target.trim()) rows.push({ key: "adoptTarget", label: "Target", value: step.target, mono: false });
    if (step.engineId.trim()) rows.push({ key: "adoptEngine", label: "CLI", value: step.engineId, mono: true });
  } else if (step.kind === "key") {
    if (step.prompt.trim()) {
      const seq = keySequenceFor(step.prompt);
      const value = seq && seq.label.toLowerCase() !== step.prompt.trim().toLowerCase() ? `${step.prompt} (${seq.label})` : step.prompt;
      rows.push({ key: "key", label: t("orch.key"), value, mono: true });
    }
  } else if (step.kind === "tell") {
    if (step.prompt.trim()) rows.push({ key: "tell", label: t("orch.prompt"), value: step.prompt, mono: false });
  } else if (step.kind === "watch") {
    if (step.prompt.trim()) rows.push({ key: "goal", label: t("watch.ui.goal"), value: shownText(step.prompt), mono: false });
  } else if (hasMessageWords(step)) {
    // It goes out in the person's name: Go is pressed knowing what was asked and what is said to it.
    const asked = context?.messages?.find((item) => item.id === step.target)?.text;
    if (asked) rows.push({ key: "asked", label: t(isAnswerStep(step) ? "orch.answerTo" : "orch.messageWas"), value: shownText(asked), mono: false });
    if (withPrompt && step.prompt.trim()) rows.push({ key: "answer", label: t(isAnswerStep(step) ? "orch.answer" : "orch.messageNew"), value: shownText(step.prompt), mono: false });
  } else if (step.kind === "talk" && step.action === "go-on") {
    if (step.prompt.trim()) rows.push({ key: "message", label: t("orch.messageWas"), value: shownText(step.prompt), mono: false });
  } else if (step.kind === "web") {
    const isFetch = (step.action || "").trim().toLowerCase() === "fetch";
    const urlOrQuery = (isFetch ? step.target || step.prompt : step.prompt || step.target).trim();
    if (urlOrQuery) {
      rows.push({
        key: "web",
        label: isFetch ? t("orch.detail.address") : t("orch.webSearch"),
        value: urlOrQuery,
        mono: true,
      });
    }
  }

  if (!rows.length) return null;
  return (
    <dl className="orch-copy-setup">
      {rows.map((row) => (
        <div key={row.key}>
          <dt>{row.label}</dt>
          <dd className={row.mono ? "mono" : undefined}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function PendingStepSummary({ step, context = null }: { step: OrchestratorStep; context?: PlanContext | null }) {
  const t = useT();
  // Streamer Mode: the branch a step names is masked like every other branch.
  const shownBranch = useShownBranch();
  const engines = useEngines().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const live = useLive().data ?? [];
  const view = useOrchestrator().data;
  const copies = view?.copies ?? [];
  const codexModels = view?.codexModels;
  const engine = engines.find((item) => item.id === step.engineId);
  const workspace = workspaces.find((item) => item.id === step.workspaceId);
  const target = live.find((item) => item.ptyId === step.target);
  const targetCopy = copies.find((item) => item.id === step.target);

  let text = "";
  if (step.kind === "start") {
    const effort = engine ? startEffort({ ...engine, ...withModels(engine, codexModels) }, step) : step.effort;
    const savedAgentName = step.agentId ? context?.agents?.find((item) => item.id === step.agentId)?.name : undefined;
    const label = savedAgentName && engine ? `${savedAgentName} (${engine.label})` : engine?.label ?? step.engineId;
    text = [
      label,
      workspace?.name ?? step.asked,
      step.branch ? shownBranch(shortBranch(step.branch)) : t("orch.inPlace"),
      step.model,
      effort && t("orch.effortIs", { effort }),
    ]
      .filter(Boolean)
      .join(" · ");
  } else if (step.kind === "apply" || step.kind === "discard") {
    text = `${step.kind === "apply" ? t("orch.applyStep") : t("orch.discard")} · ${targetCopy ? shownBranch(targetCopy.name) : step.asked}`;
  } else if (step.kind === "stop") {
    text = `${t("orch.close")} · ${sessionLabel(target, workspaces) || step.asked}`;
  } else if (step.kind === "workspace") {
    text = `${t(otherStepKey(step))} · ${step.name || step.asked || ""}`;
  } else if (step.kind === "tell") {
    text = [t("orch.tell"), sessionLabel(target, workspaces) || step.asked, tellWhen(step, t)].filter(Boolean).join(" · ");
  } else if (step.kind === "shell") {
    text = [t("orch.shell"), workspace?.name || step.asked].filter(Boolean).join(" · ");
  } else if (step.kind === "command") {
    text = [t("orch.command"), step.asked || step.prompt || step.target].filter(Boolean).join(" · ");
  } else if (step.kind === "adopt") {
    text = [t("orch.adopt"), step.asked || step.target, workspace?.name].filter(Boolean).join(" · ");
  } else if (step.kind === "key") {
    text = [t("orch.key"), sessionLabel(target, workspaces) || step.asked].filter(Boolean).join(" · ");
  } else if (step.kind === "web") {
    text = [t(otherStepKey(step)), step.asked].filter(Boolean).join(" · ");
  } else if (step.kind === "watch") {
    text = [t(otherStepKey(step)), watchStepText(step, t)].filter(Boolean).join(" · ");
  } else if (step.kind === "computer") {
    text = `${t("orch.computer")} · ${describeComputerStep(step)}`;
  } else if (step.kind === "reminder") {
    text = [t(otherStepKey(step)), step.prompt || step.asked, reminderTimes(step, t.language, (times) => t("reminder.alsoBefore", { times }))].filter(Boolean).join(" · ");
  } else if (
    step.kind === "agent" ||
    step.kind === "skill" ||
    step.kind === "routine" ||
    step.kind === "task" ||
    step.kind === "chat" ||
    step.kind === "run" ||
    step.kind === "talk" ||
    step.kind === "verify" ||
    step.kind === "memory" ||
    // A setting says what it changes, not only the name it carries ("Settings · CLI · Claude Code (claude)").
    step.kind === "settings"
  ) {
    const detail = step.asked || step.name || step.prompt || (step.kind === "talk" && step.agents?.length ? t.count("watch.ui.clis", step.agents.length) : "");
    text = [t(otherStepKey(step)), detail].filter(Boolean).join(" · ");
  } else {
    text = step.name || step.asked || step.prompt || step.kind;
  }

  const copySetup = copySetupChange(step);
  const details = step.details ?? [];
  const hasPreview =
    step.kind === "computer" ||
    (step.kind === "shell" && Boolean(step.prompt.trim())) ||
    (step.kind === "key" && Boolean(step.prompt.trim())) ||
    (step.kind === "tell" && Boolean(step.prompt.trim())) ||
    (step.kind === "watch" && Boolean(step.prompt.trim())) ||
    hasMessageWords(step) ||
    (step.kind === "talk" && step.action === "go-on") ||
    (step.kind === "web" && Boolean((step.target || step.prompt).trim()));
  const caution = isCautionStep(step, context);
  const surfaceBadge = step.kind === "computer" ? SURFACE_BADGE[parseComputerSurface(step.options, step.target, step.action || step.prompt)] : null;

  return (
    <div className={`viby-pending-item${copySetup || details.length || hasPreview ? " wide" : ""}`}>
      {surfaceBadge && <Chip tone="info">{surfaceBadge}</Chip>}
      <Chip tone={caution ? "warn" : "accent"} icon={caution ? AlertTriangle : undefined}>
        {text}
      </Chip>
      {step.kind === "start" && step.agyOrchestrator?.enabled && (
        <span className="chip accent">{formatAgyOrchestratorSummary(step.agyOrchestrator)}</span>
      )}
      {step.kind === "start" && step.cliMode && (
        <span className="chip">{step.cliMode}</span>
      )}
      {step.kind === "start" && step.swarm && (
        <span className="chip" {...tipProps(t("orch.swarmTip"))}>
          <Network size={11} />
          {t("orch.swarm")}
        </span>
      )}
      {step.kind === "start" && step.autoReply && (
        <span className="chip" {...tipProps(t("orch.autoReplyTip"))}>
          {t("orch.crew.auto")}
        </span>
      )}
      {step.kind === "start" && step.branch && step.dirty ? (
        <span className="orch-warn">{t.count("orch.dirty", step.dirty, { workspace: workspace?.name ?? "" })}</span>
      ) : null}
      {copySetup && <CopySetupLines change={copySetup} />}
      <SettingsDetailLines details={details} />
      {hasPreview && <StepPreviewLines step={step} context={context} />}
    </div>
  );
}

/**
 * What a copy-setup step changes, line by line, so Go is pressed knowing the command every new
 * copy will run and what it brings along. `withCommand` false leaves the command to the box below.
 */
export function CopySetupLines({ change, withCommand = true }: { change: CopySetupChange; withCommand?: boolean }) {
  const t = useT();
  const list = (items: string[]) => (items.length ? items.join("  ") : t("orch.copyNone"));
  const rows: Array<[string, string, boolean]> = [];
  if (change.files !== undefined) rows.push([t("orch.copyFiles"), change.files === null ? t("orch.copyFilesDefault") : list(change.files), Boolean(change.files?.length)]);
  if (change.folders !== undefined) rows.push([t("orch.copyFolders"), list(change.folders), change.folders.length > 0]);
  if (change.worktreeInclude !== undefined) rows.push([t("orch.copyInclude"), change.worktreeInclude ? t("orch.copyIncludeOn") : t("orch.copyIncludeOff"), false]);
  if (withCommand && change.command !== undefined) rows.push([t("orch.copyCommand"), change.command || t("orch.copyRemoved"), Boolean(change.command)]);
  if (!rows.length) return null;
  return (
    <dl className="orch-copy-setup">
      {rows.map(([label, value, code]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={code ? "mono" : undefined}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const DETAIL_KEY: Record<SettingsDetail["kind"], Key> = {
  program: "orch.detail.program",
  name: "orch.detail.name",
  args: "orch.detail.args",
  promptArgs: "orch.detail.promptArgs",
  continueArgs: "orch.detail.continueArgs",
  command: "orch.detail.command",
  shell: "orch.detail.shell",
  address: "orch.detail.address",
  folder: "orch.detail.folder",
  paths: "orch.detail.paths",
  nudges: "orch.detail.nudges",
};

/**
 * What a settings step saves, line by line (settingsStepDetails): a CLI's arguments, a command, a
 * path, each whole and wrapped, with what it replaces, so Go is pressed knowing what it approves.
 */
export function SettingsDetailLines({ details }: { details: SettingsDetail[] }) {
  const t = useT();
  // A folder, an address or a command line: home folders, private addresses and keys are masked in Streamer Mode.
  const shownText = useShownText();
  if (!details.length) return null;
  return (
    <dl className="orch-copy-setup">
      {details.map((line, index) => (
        <div key={`${line.kind}-${index}`}>
          <dt>{t(DETAIL_KEY[line.kind])}</dt>
          <dd className={line.value ? "mono" : undefined}>
            {shownText(line.value) || t("orch.detail.none")}
            {line.was !== undefined && <span className="orch-detail-was">{t("orch.detail.was", { value: shownText(line.was) || t("orch.detail.none") })}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function EditableStepRow({
  turnId,
  step,
  plan,
  context = null,
  issue,
}: {
  turnId: string;
  step: OrchestratorStep;
  plan: OrchestratorStep[];
  context?: PlanContext | null;
  issue: StepIssue | null;
}) {
  const t = useT();
  // Streamer Mode: a folder or branch is shown masked and can't be edited until it is off.
  const { active: privacyOn } = usePrivacy();
  const shownPath = useShownPath();
  const shownBranch = useShownBranch();
  const engines = useEngines().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const live = useLive().data ?? [];
  const view = useOrchestrator().data;
  const copies = view?.copies ?? [];
  const codexModels = view?.codexModels;
  const [edit] = useAction(async (patch: StepPatch) => call("orchestrator.editStep", turnId, step.id, patch), t("orch.failed"));
  const [remove] = useAction(async () => call("orchestrator.removeStep", turnId, step.id), t("orch.failed"));

  const engine = engines.find((item) => item.id === step.engineId);
  const planned = plan.filter((item) => item.kind === "workspace" && item.state !== "failed" && item.state !== "skipped");
  const workspace = workspaces.find((item) => item.id === step.workspaceId);
  const plannedWorkspace = planned.find((item) => plannedId(item.id) === step.workspaceId);
  const target = live.find((item) => item.ptyId === step.target);
  const targetCopy = copies.find((item) => item.id === step.target);

  const computerAction = step.kind === "computer" ? normalizeComputerAction(step.action || step.prompt) : null;
  const computerSurface = step.kind === "computer" ? SURFACE_BADGE[parseComputerSurface(step.options, step.target, step.action || step.prompt)] : null;

  let controls: ReactNode;
  if (step.kind === "computer") {
    controls = (
      <div className="orch-step-line">
        <strong>{t("orch.computer")}</strong>
        {computerSurface && <Chip tone="info">{computerSurface}</Chip>}
        <span className="truncate">{describeComputerStep(step)}</span>
      </div>
    );
  } else if (step.kind === "workspace" && (!step.action || step.action === "create")) {
    controls = (
      <div className="orch-step-line">
        <strong>{t("orch.makeWorkspace")}</strong>
        <InlineField value={step.name ?? ""} label={t("orch.workspaceName")} width={140} onDone={(name) => void edit({ name })} />
        <InlineField
          value={step.folder ?? ""}
          shown={privacyOn ? shownPath(step.folder ?? "") : undefined}
          label={t("orch.folder")}
          tip={t("orch.folderTip")}
          mono
          width={230}
          onDone={(folder) => void edit({ folder })}
        />
        <label className="orch-check" {...tipProps(t("orch.gitInitTip"))}>
          <input type="checkbox" checked={Boolean(step.git)} onChange={(event) => void edit({ git: event.target.checked })} />
          {t("orch.gitInit")}
        </label>
      </div>
    );
  } else if (step.kind === "start") {
    controls = (
      <div className="orch-step-line">
        <Select value={step.engineId} aria-label={t("orch.engine")} onChange={(event) => void edit({ engineId: event.target.value })}>
          {!engines.some((item) => item.id === step.engineId) && <option value="">{t("orch.pickEngine")}</option>}
          {engines.map((item) => (
            <option key={item.id} value={item.id} disabled={!item.available && item.id !== step.engineId}>
              {item.label}
              {item.available ? "" : ` ${t("common.notOnPath")}`}
            </option>
          ))}
        </Select>
        <Select value={step.workspaceId} aria-label={t("orch.workspace")} onChange={(event) => void edit({ workspaceId: event.target.value })}>
          {!workspace && !plannedWorkspace && <option value="">{t("orch.pickWorkspace")}</option>}
          {planned.map((item) => (
            <option key={item.id} value={plannedId(item.id)}>
              {t("orch.planned", { name: item.name ?? "" })}
            </option>
          ))}
          {workspaces.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
        <BranchField value={step.branch} shown={privacyOn ? shownBranch(step.branch) : undefined} onDone={(branch) => void edit({ branch })} />
        <ModelField engine={engine} value={step.model ?? ""} onDone={(model) => void edit({ model })} />
        <EffortPick engine={engine} models={codexModels} step={step} onChange={(effort) => void edit({ effort })} />
        {engine && launchKind(engine) === "agy" && (
          <AgyOrchestratorPicker
            variant="compact"
            engine={engine}
            value={step.agyOrchestrator ?? null}
            onChange={(agyOrchestrator) => void edit({ agyOrchestrator })}
            testId={`viby-step-agy-orch-${step.id}`}
          />
        )}
        <label className="orch-check" {...tipProps(t("orch.swarmTip"))}>
          <input type="checkbox" checked={Boolean(step.swarm)} onChange={(event) => void edit({ swarm: event.target.checked })} />
          {t("orch.swarm")}
        </label>
        <label className="orch-check" {...tipProps(t("orch.autoReplyTip"))}>
          <input type="checkbox" checked={Boolean(step.autoReply)} onChange={(event) => void edit({ autoReply: event.target.checked })} />
          {t("orch.crew.auto")}
        </label>
      </div>
    );
  } else if (step.kind === "verify") {
    controls = (
      <div className="orch-step-line">
        <strong>{t("orch.verify")}</strong>
        <Select value={step.workspaceId} aria-label={t("orch.workspace")} onChange={(event) => void edit({ workspaceId: event.target.value })}>
          {!workspace && !plannedWorkspace && <option value="">{t("orch.pickWorkspace")}</option>}
          {planned.map((item) => (
            <option key={item.id} value={plannedId(item.id)}>
              {t("orch.planned", { name: item.name ?? "" })}
            </option>
          ))}
          {workspaces.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </Select>
      </div>
    );
  } else if (
    step.kind === "workspace" ||
    step.kind === "lookup" ||
    step.kind === "web" ||
    step.kind === "inspect" ||
    step.kind === "shell" ||
    step.kind === "key" ||
    step.kind === "workbench" ||
    step.kind === "settings" ||
    step.kind === "task" ||
    step.kind === "routine" ||
    step.kind === "agent" ||
    step.kind === "skill" ||
    step.kind === "chat" ||
    step.kind === "run" ||
    step.kind === "talk" ||
    step.kind === "memory"
  ) {
    controls = (
      <div className="orch-step-line">
        <strong>{t(otherStepKey(step))}</strong>
        <span className="truncate">
          {step.kind === "task" && step.name && step.action !== "edit"
            ? [step.name, step.asked].filter(Boolean).join(" · ")
            : step.kind === "key"
              ? // Which key goes in, not only where: "yes" and Ctrl+C read the same otherwise.
                [step.prompt, step.asked].filter(Boolean).join(" · ")
              : step.asked || step.name || step.prompt}
        </span>
      </div>
    );
  } else if (step.kind === "watch") {
    const timed = step.action !== "stop";
    const currentAllowed: readonly WatchExtra[] = allowedBy(step.options) ?? context?.watch?.allowed ?? [];
    controls = (
      <div className="vstack" style={{ gap: 6 }}>
        <div className="orch-step-line">
          <strong>{t(otherStepKey(step))}</strong>
          <span>{watchStepText(step, t)}</span>
          {timed && (
            <InlineField
              value={step.schedule && !Number.isNaN(Date.parse(step.schedule)) ? localStamp(step.schedule) : (step.schedule ?? "")}
              label={t("watch.ui.when")}
              tip={t("reminder.whenTip")}
              width={150}
              onDone={(schedule) => void edit({ schedule })}
            />
          )}
        </div>
        {timed && (
          <div className="hstack wrap" style={{ gap: 4 }}>
            {WATCH_EXTRAS.map((extra) => {
              const on = currentAllowed.includes(extra);
              const next = on ? currentAllowed.filter((item) => item !== extra) : WATCH_EXTRAS.filter((item) => item === extra || currentAllowed.includes(item));
              return (
                <button
                  key={extra}
                  type="button"
                  className={`viby-chip${on ? " on" : ""}`}
                  aria-pressed={on}
                  {...tipProps(t(`watch.ui.may.${extra}Hint` as const))}
                  onClick={() => void edit({ options: allowOption(next) })}
                >
                  <span>{t(`watch.ui.may.${extra}` as const)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  } else if (step.kind === "reminder") {
    const timed = step.action !== "done" && step.action !== "delete";
    controls = (
      <div className="orch-step-line">
        <strong>{t(otherStepKey(step))}</strong>
        {step.target && <span className="truncate">{step.asked}</span>}
        {timed && (
          <InlineField
            value={step.schedule && !Number.isNaN(Date.parse(step.schedule)) ? localStamp(step.schedule) : (step.schedule ?? "")}
            label={t("reminder.when")}
            tip={t("reminder.whenTip")}
            width={150}
            onDone={(schedule) => void edit({ schedule })}
          />
        )}
        {timed && <span className="faint small">{reminderTimes(step, t.language, (times) => t("reminder.alsoBefore", { times }))}</span>}
      </div>
    );
  } else {
    controls = (
      <div className="orch-step-line">
        <strong>{step.kind === "apply" ? t("orch.applyStep") : step.kind === "discard" ? t("orch.discard") : step.kind === "stop" ? t("orch.close") : step.kind}</strong>
        <span className="truncate">{(targetCopy ? shownBranch(targetCopy.name) : "") || sessionLabel(target, workspaces) || step.asked || step.prompt}</span>
        {tellWhen(step, t) && <span className="faint small">{tellWhen(step, t)}</span>}
      </div>
    );
  }

  const copySetup = copySetupChange(step);
  const computerEditable = step.kind === "computer" && (computerAction === "type" || computerAction === "key" || computerAction === "focus-window");
  const showPromptBox =
    Boolean(copySetup) ||
    computerEditable ||
    step.kind === "start" ||
    step.kind === "tell" ||
    (step.kind === "watch" && step.action !== "stop") ||
    hasMessageWords(step) ||
    step.kind === "shell" ||
    step.kind === "verify" ||
    (step.kind === "memory" && step.action !== "clear") ||
    (step.kind === "reminder" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "task" && Boolean(step.name || step.action === "create" || step.action === "create-run" || step.action === "edit" || step.action === "continue")) ||
    (step.kind === "routine" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "agent" && (step.action === "create" || step.action === "edit" || step.action === "memory-set" || step.action === "memory-append")) ||
    (step.kind === "skill" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "chat" && (step.action === "create" || step.action === "send"));

  const promptValue =
    computerEditable && computerAction === "focus-window"
      ? step.target || step.prompt
      : computerEditable && computerAction === "key"
        ? step.prompt || step.target
        : step.prompt;
  const promptMono = Boolean(copySetup) || step.kind === "shell" || (computerEditable && (computerAction === "type" || computerAction === "key"));

  return (
    <div className={`orch-step${issue ? " has-issue" : ""}`}>
      <div className="vstack grow" style={{ gap: 6, minWidth: 0 }}>
        {controls}
        {copySetup && <CopySetupLines change={copySetup} withCommand={false} />}
        <SettingsDetailLines details={step.details ?? []} />
        {step.kind === "computer" && <StepPreviewLines step={step} withPrompt={!computerEditable} />}
        {(hasMessageWords(step) || (step.kind === "talk" && step.action === "go-on")) && <StepPreviewLines step={step} context={context} withPrompt={false} />}
        {showPromptBox && (
          <PromptBox
            value={promptValue}
            label={copySetup ? t("orch.copyCommand") : computerAction === "key" ? t("orch.key") : step.kind === "watch" ? t("watch.ui.goal") : isAnswerStep(step) ? t("orch.answer") : hasMessageWords(step) ? t("orch.messageNew") : t("orch.prompt")}
            mono={promptMono}
            placeholder={copySetup ? t("orch.copyCommandUnchanged") : step.kind === "start" || step.kind === "shell" ? t("orch.promptEmpty") : undefined}
            onDone={(next) => {
              if (next === promptValue) return;
              if (computerEditable && computerAction === "focus-window") {
                void edit({ target: next, prompt: "" });
              } else {
                void edit({ prompt: next });
              }
            }}
          />
        )}
        {step.kind === "start" && step.branch && step.dirty ? (
          <span className="orch-warn">{t.count("orch.dirty", step.dirty, { workspace: workspace?.name ?? "" })}</span>
        ) : null}
        {issue && <span className="orch-issue">{(context && stepValidationError(step, context)) || t(issueKey(step, issue, context?.now), { asked: step.asked || "?" })}</span>}
      </div>
      <Button size="sm" variant="ghost" icon={X} tip={t("orch.removeStep")} onClick={() => void remove()} />
    </div>
  );
}

function InlineField({
  value,
  shown,
  label,
  tip,
  mono,
  width,
  onDone,
}: {
  value: string;
  /** Shown instead of the value, read-only (Streamer Mode masks a folder this way). */
  shown?: string;
  label: string;
  tip?: string;
  mono?: boolean;
  width?: number;
  onDone: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(value);
  }, [value]);
  // The latest onDone, read when the timer fires: callers pass a new arrow each render, and during a
  // call the thread re-renders with every meter tick, which would restart the timer before it ever fired.
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    const trimmed = text.trim();
    if (trimmed === value) return;
    const timer = setTimeout(() => doneRef.current(trimmed), 250);
    return () => clearTimeout(timer);
  }, [text, value]);
  if (shown !== undefined) {
    return <input className={`orch-field privacy-masked${mono ? " mono" : ""}`} style={width ? { width } : undefined} value={shown} aria-label={label} readOnly {...(tip ? tipProps(tip) : {})} />;
  }
  return (
    <input
      className={`orch-field${mono ? " mono" : ""}`}
      style={width ? { width } : undefined}
      value={text}
      aria-label={label}
      placeholder={label}
      {...(tip ? tipProps(tip) : {})}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") (event.target as HTMLInputElement).blur();
      }}
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={() => {
        focused.current = false;
        const trimmed = text.trim();
        setText(trimmed);
        if (trimmed !== value) onDone(trimmed);
      }}
    />
  );
}

function BranchField({ value, shown, onDone }: { value: string; shown?: string; onDone: (branch: string) => void }) {
  const t = useT();
  const [branch, setBranch] = useState(value);
  useEffect(() => setBranch(value), [value]);
  return (
    <label className="orch-branch" {...tipProps(t("orch.branchTip"))}>
      <GitBranch size={12} />
      <input
        className={shown !== undefined ? "mono privacy-masked" : "mono"}
        value={shown ?? branch}
        readOnly={shown !== undefined}
        aria-label={t("orch.branch")}
        placeholder={t("orch.noBranch")}
        onChange={(event) => setBranch(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        }}
        onBlur={() => branch.trim() !== value && onDone(branch.trim())}
      />
    </label>
  );
}

function ModelField({ engine, value, onDone }: { engine: Engine | undefined; value: string; onDone: (model: string) => void }) {
  const t = useT();
  const [model, setModel] = useState(value);
  useEffect(() => setModel(value), [value]);
  const usable = Boolean(engine && takesModel(engine));
  const known = engine && launchKind(engine) === "claude" ? KNOWN_MODELS.claude : undefined;
  const list = `orch-models-${engine?.id ?? "none"}`;
  return (
    <label className="orch-branch" {...tipProps(usable ? t("orch.stepModelTip") : t("orch.noModel"))}>
      <input
        className="mono"
        style={{ width: 120 }}
        value={model}
        disabled={!usable}
        list={known ? list : undefined}
        aria-label={t("orch.model")}
        placeholder={usable ? t("orch.modelDefault") : t("orch.noModel")}
        onChange={(event) => setModel(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        }}
        onBlur={() => {
          const cleaned = cleanModel(model);
          setModel(cleaned);
          if (cleaned !== value) onDone(cleaned);
        }}
      />
      {known && (
        <datalist id={list}>
          {known.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      )}
    </label>
  );
}

function EffortPick({ engine, models, step, onChange }: { engine: Engine | undefined; models: PlannerModel[] | undefined; step: OrchestratorStep; onChange: (effort: string) => void }) {
  const t = useT();
  const value = step.effort ?? "";
  const cli = engine && { ...engine, ...withModels(engine, models) };
  // Codex's levels are its model's own: Ultra is there only where the model has it.
  const levels = cli ? startEfforts(cli, step.model) : [];
  const swarmLevel = cli && !value ? startEffort(cli, step) : "";
  if (!levels.length && !value) {
    return (
      <Select value="" disabled aria-label={t("orch.effort")} {...tipProps(t("orch.noEffortTip"))}>
        <option value="">{t("orch.noEffort")}</option>
      </Select>
    );
  }
  return (
    <Select value={value} aria-label={t("orch.effort")} onChange={(event) => onChange(event.target.value)}>
      <option value="">{swarmLevel ? t("orch.effortIs", { effort: swarmLevel }) : t("orch.effortDefault")}</option>
      {value && !levels.includes(value) && <option value={value}>{value}</option>}
      {levels.map((level) => (
        <option key={level} value={level}>
          {t("orch.effortIs", { effort: level })}
        </option>
      ))}
    </Select>
  );
}

function PromptBox({
  value,
  label,
  placeholder,
  mono,
  onDone,
}: {
  value: string;
  label: string;
  placeholder?: string;
  mono?: boolean;
  onDone: (text: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(value);
  }, [value]);
  // As in InlineField: the latest onDone, so re-renders during a call don't keep restarting the timer.
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  useEffect(() => {
    if (text === value) return;
    const timer = setTimeout(() => doneRef.current(text), 250);
    return () => clearTimeout(timer);
  }, [text, value]);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const raf = requestAnimationFrame(() => {
      const current = ref.current;
      if (!current) return;
      const scroller = current.closest<HTMLElement>(".orch-turns");
      const prevTop = scroller?.scrollTop ?? 0;
      current.style.height = "0px";
      current.style.height = `${Math.min(200, Math.max(40, current.scrollHeight + 2))}px`;
      if (scroller && scroller.scrollTop !== prevTop) scroller.scrollTop = prevTop;
    });
    return () => cancelAnimationFrame(raf);
  }, [text]);
  return (
    <textarea
      ref={ref}
      className={`orch-prompt${mono ? " mono" : ""}`}
      value={text}
      aria-label={label}
      placeholder={placeholder}
      onChange={(event) => setText(event.target.value)}
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={() => {
        focused.current = false;
        onDone(text);
      }}
    />
  );
}
