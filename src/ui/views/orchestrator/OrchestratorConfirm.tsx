import { GitBranch, Network, Pencil, Play, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { Engine, OrchestratorStep, OrchestratorTurn, StepIssue, StepPatch } from "../../../shared/api.js";
import { cleanModel, launchKind, type PlannerModel, startEffort, startEfforts, takesModel } from "../../../shared/launch-options.js";
import { copySetupChange, type CopySetupChange } from "../../../shared/copy-setup.js";
import { KNOWN_MODELS, plannedId, stepIssue, withModels, withPlannedWorkspaces, type SettingsDetail } from "../../../shared/orchestrator.js";
import { call, useEngines, useLive, useOrchestrator, useWorkspaces } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Chip, Select } from "../../components/ui.js";
import { useT, type Key } from "../../i18n/index.js";
import { useAction } from "../../state.js";
import { issueKey, otherStepKey, sessionLabel, shortBranch, usePlanContext } from "./shared.js";

export function WaitingConfirm({ turn, callOn }: { turn: OrchestratorTurn; callOn: boolean }) {
  const t = useT();
  const steps = turn.steps ?? [];
  const { context: here, ready } = usePlanContext();
  const context = useMemo(() => withPlannedWorkspaces(here, steps), [here, steps]);
  const [run, running] = useAction(async () => call("orchestrator.run", turn.id), t("orch.failed"));
  const [cancel] = useAction(async () => call("orchestrator.cancel", turn.id), t("orch.failed"));
  const blocked = ready ? steps.filter((step) => stepIssue(step, context)).length : 0;
  const [editing, setEditing] = useState(false);
  const showEditor = editing || blocked > 0;

  return (
    <div className="viby-confirm">
      {!showEditor ? (
        <div className="viby-confirm-summary">
          {steps.map((step) => (
            <PendingStepSummary key={step.id} step={step} />
          ))}
        </div>
      ) : (
        <div className="viby-confirm-editor">
          {steps.map((step) => (
            <EditableStepRow key={step.id} turnId={turn.id} step={step} plan={steps} issue={ready ? stepIssue(step, context) : null} />
          ))}
        </div>
      )}
      <div className="viby-confirm-foot">
        {blocked > 0 && blocked < steps.length && <span className="faint grow">{t.count("orch.skipNote", blocked)}</span>}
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

function PendingStepSummary({ step }: { step: OrchestratorStep }) {
  const t = useT();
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
    text = [
      engine?.label ?? step.engineId,
      workspace?.name ?? step.asked,
      step.branch ? shortBranch(step.branch) : t("orch.inPlace"),
      step.model,
      effort && t("orch.effortIs", { effort }),
    ]
      .filter(Boolean)
      .join(" · ");
  } else if (step.kind === "apply" || step.kind === "discard") {
    text = `${step.kind === "apply" ? t("orch.applyStep") : t("orch.discard")} · ${targetCopy?.name ?? step.asked}`;
  } else if (step.kind === "stop") {
    text = `${t("orch.close")} · ${sessionLabel(target, workspaces) || step.asked}`;
  } else if (step.kind === "workspace") {
    text = `${t(otherStepKey(step))} · ${step.name || step.asked || ""}`;
  } else if (step.kind === "tell") {
    text = `${t("orch.tell")} · ${sessionLabel(target, workspaces) || step.asked}`;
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
    step.kind === "computer" ||
    // A setting says what it changes, not only the name it carries ("Settings · CLI · Claude Code (claude)").
    step.kind === "settings"
  ) {
    text = [t(otherStepKey(step)), step.asked || step.name || step.prompt].filter(Boolean).join(" · ");
  } else {
    text = step.name || step.asked || step.prompt || step.kind;
  }

  const copySetup = copySetupChange(step);
  const details = step.details ?? [];
  return (
    <div className={`viby-pending-item${copySetup || details.length ? " wide" : ""}`}>
      <Chip tone="accent">{text}</Chip>
      {step.kind === "start" && step.swarm && (
        <span className="chip" {...tipProps(t("orch.swarmTip"))}>
          <Network size={11} />
          {t("orch.swarm")}
        </span>
      )}
      {step.kind === "start" && step.branch && step.dirty ? (
        <span className="orch-warn">{t.count("orch.dirty", step.dirty, { workspace: workspace?.name ?? "" })}</span>
      ) : null}
      {copySetup && <CopySetupLines change={copySetup} />}
      <SettingsDetailLines details={details} />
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
  if (!details.length) return null;
  return (
    <dl className="orch-copy-setup">
      {details.map((line, index) => (
        <div key={`${line.kind}-${index}`}>
          <dt>{t(DETAIL_KEY[line.kind])}</dt>
          <dd className={line.value ? "mono" : undefined}>
            {line.value || t("orch.detail.none")}
            {line.was !== undefined && <span className="orch-detail-was">{t("orch.detail.was", { value: line.was || t("orch.detail.none") })}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function EditableStepRow({
  turnId,
  step,
  plan,
  issue,
}: {
  turnId: string;
  step: OrchestratorStep;
  plan: OrchestratorStep[];
  issue: StepIssue | null;
}) {
  const t = useT();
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

  let controls: ReactNode;
  if (step.kind === "workspace" && (!step.action || step.action === "create")) {
    controls = (
      <div className="orch-step-line">
        <strong>{t("orch.makeWorkspace")}</strong>
        <InlineField value={step.name ?? ""} label={t("orch.workspaceName")} width={140} onDone={(name) => void edit({ name })} />
        <InlineField value={step.folder ?? ""} label={t("orch.folder")} tip={t("orch.folderTip")} mono width={230} onDone={(folder) => void edit({ folder })} />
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
        <BranchField value={step.branch} onDone={(branch) => void edit({ branch })} />
        <ModelField engine={engine} value={step.model ?? ""} onDone={(model) => void edit({ model })} />
        <EffortPick engine={engine} models={codexModels} step={step} onChange={(effort) => void edit({ effort })} />
        <label className="orch-check" {...tipProps(t("orch.swarmTip"))}>
          <input type="checkbox" checked={Boolean(step.swarm)} onChange={(event) => void edit({ swarm: event.target.checked })} />
          {t("orch.swarm")}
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
  } else {
    controls = (
      <div className="orch-step-line">
        <strong>{step.kind === "apply" ? t("orch.applyStep") : step.kind === "discard" ? t("orch.discard") : step.kind === "stop" ? t("orch.close") : step.kind}</strong>
        <span className="truncate">{targetCopy?.name || sessionLabel(target, workspaces) || step.asked || step.prompt}</span>
      </div>
    );
  }

  const copySetup = copySetupChange(step);
  const showPromptBox =
    Boolean(copySetup) ||
    step.kind === "start" ||
    step.kind === "tell" ||
    step.kind === "shell" ||
    step.kind === "verify" ||
    (step.kind === "memory" && step.action !== "clear") ||
    (step.kind === "task" && Boolean(step.name || step.action === "create" || step.action === "create-run" || step.action === "edit" || step.action === "continue")) ||
    (step.kind === "routine" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "agent" && (step.action === "create" || step.action === "edit" || step.action === "memory-set" || step.action === "memory-append")) ||
    (step.kind === "skill" && (step.action === "create" || step.action === "edit")) ||
    (step.kind === "chat" && (step.action === "create" || step.action === "send"));

  return (
    <div className={`orch-step${issue ? " has-issue" : ""}`}>
      <div className="vstack grow" style={{ gap: 6, minWidth: 0 }}>
        {controls}
        {copySetup && <CopySetupLines change={copySetup} withCommand={false} />}
        <SettingsDetailLines details={step.details ?? []} />
        {showPromptBox && (
          <PromptBox
            value={step.prompt}
            label={copySetup ? t("orch.copyCommand") : t("orch.prompt")}
            mono={Boolean(copySetup)}
            placeholder={copySetup ? t("orch.copyCommandUnchanged") : step.kind === "start" || step.kind === "shell" ? t("orch.promptEmpty") : undefined}
            onDone={(prompt) => prompt !== step.prompt && void edit({ prompt })}
          />
        )}
        {step.kind === "start" && step.branch && step.dirty ? (
          <span className="orch-warn">{t.count("orch.dirty", step.dirty, { workspace: workspace?.name ?? "" })}</span>
        ) : null}
        {issue && <span className="orch-issue">{t(issueKey(step, issue), { asked: step.asked || "?" })}</span>}
      </div>
      <Button size="sm" variant="ghost" icon={X} tip={t("orch.removeStep")} onClick={() => void remove()} />
    </div>
  );
}

function InlineField({
  value,
  label,
  tip,
  mono,
  width,
  onDone,
}: {
  value: string;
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

function BranchField({ value, onDone }: { value: string; onDone: (branch: string) => void }) {
  const t = useT();
  const [branch, setBranch] = useState(value);
  useEffect(() => setBranch(value), [value]);
  return (
    <label className="orch-branch" {...tipProps(t("orch.branchTip"))}>
      <GitBranch size={12} />
      <input
        className="mono"
        value={branch}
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
    node.style.height = "0px";
    node.style.height = `${Math.min(200, Math.max(40, node.scrollHeight + 2))}px`;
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
