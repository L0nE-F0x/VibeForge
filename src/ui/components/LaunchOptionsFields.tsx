import { ChevronDown, ChevronRight, SlidersHorizontal } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { Engine } from "../../shared/api.js";
import {
  cliModes,
  formatAgyOrchestratorSummary,
  launchKind,
  startEfforts,
  takesModel,
  validateLaunchConfig,
  type AgyOrchestratorConfig,
} from "../../shared/launch-options.js";
import { useT } from "../i18n/index.js";
import { usePlannerModels } from "../planner-models.js";
import { AgyOrchestratorPicker } from "./AgyOrchestratorPicker.js";
import { tipProps } from "./Tooltip.js";
import { Button, Field, Input, Popover, Select } from "./ui.js";

export interface LaunchOptionsValue {
  engine?: string;
  model?: string;
  effort?: string;
  cliMode?: string;
  agyOrchestrator?: AgyOrchestratorConfig | null;
}

export interface LaunchOptionsFieldsProps {
  engines: Engine[];
  /** Base engine when overriding (e.g. an agent's engine on a task or routine). */
  baseEngineId?: string;
  /** Show an optional CLI override selector above model/effort/mode. */
  allowEngineOverride?: boolean;
  value: LaunchOptionsValue;
  onChange: (patch: Partial<LaunchOptionsValue>) => void;
  variant?: "form" | "compact";
  disabled?: boolean;
  /** Collapse behind a toggle button until opened (or until any override is set). */
  collapsible?: boolean;
  /** Hide the Antigravity Orchestrator section when rendered beside a standalone picker. */
  hideAgyOrch?: boolean;
  testId?: string;
}

/**
 * Shared pre-launch options control (optional CLI override, Model, Reasoning effort, CLI mode,
 * and Antigravity Orchestrator) used across Agents, Tasks, Routines, and Chat.
 */
export function LaunchOptionsFields({
  engines,
  baseEngineId,
  allowEngineOverride = false,
  value,
  onChange,
  variant = "form",
  disabled = false,
  collapsible = false,
  hideAgyOrch = false,
  testId,
}: LaunchOptionsFieldsProps) {
  const t = useT();
  const uid = useId();
  const hasAny = Boolean(
    (allowEngineOverride && value.engine) ||
      value.model?.trim() ||
      value.effort ||
      value.cliMode ||
      value.agyOrchestrator?.enabled,
  );
  const [open, setOpen] = useState(!collapsible || hasAny);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const availableEngines = useMemo(() => engines.filter((item) => item.available), [engines]);
  const effectiveEngineId = (allowEngineOverride ? value.engine : undefined) || baseEngineId || "";
  const effectiveEngine = useMemo(
    () => engines.find((item) => item.id === effectiveEngineId) ?? null,
    [engines, effectiveEngineId],
  );
  const baseEngine = useMemo(
    () => engines.find((item) => item.id === baseEngineId) ?? null,
    [engines, baseEngineId],
  );

  const panelActive = variant === "compact" ? Boolean(anchor) : open;
  const { models } = usePlannerModels(effectiveEngine ?? undefined, panelActive);
  const supportsModel = Boolean(effectiveEngine && takesModel(effectiveEngine));
  const isAgy = Boolean(!hideAgyOrch && effectiveEngine && launchKind(effectiveEngine) === "agy");
  const efforts = useMemo(
    () =>
      effectiveEngine
        ? startEfforts(
            { id: effectiveEngine.id, bin: effectiveEngine.bin, args: effectiveEngine.args, models },
            value.model,
          )
        : [],
    [effectiveEngine, models, value.model],
  );
  const modes = useMemo(() => (effectiveEngine ? cliModes(effectiveEngine) : []), [effectiveEngine]);

  const validation = useMemo(() => {
    if (!effectiveEngine) return { ok: true as const };
    return validateLaunchConfig(effectiveEngine, {
      model: value.model?.trim() || undefined,
      effort: value.effort || undefined,
      cliMode: value.cliMode || undefined,
      agyOrchestrator: isAgy ? (value.agyOrchestrator ?? undefined) : undefined,
    });
  }, [effectiveEngine, value.model, value.effort, value.cliMode, value.agyOrchestrator, isAgy]);

  const hasControls = allowEngineOverride || supportsModel || efforts.length > 0 || modes.length > 0 || isAgy;
  if (!hasControls) return null;

  const listId = `${uid}-models`;
  const summaryParts = [
    value.model?.trim(),
    value.effort,
    value.cliMode,
    isAgy && value.agyOrchestrator?.enabled ? formatAgyOrchestratorSummary(value.agyOrchestrator) : "",
  ].filter(Boolean);
  const summary = summaryParts.join(" · ");

  const fields = (
    <div className="vstack" style={{ gap: 10 }} data-testid={testId}>
      {(allowEngineOverride || supportsModel) && (
        <div className={allowEngineOverride && supportsModel ? "form-grid" : "vstack"} style={{ gap: 10 }}>
          {allowEngineOverride && (
            <Field label={t("common.engine")}>
              <Select
                value={value.engine ?? ""}
                disabled={disabled}
                onChange={(event) => {
                  const nextEngine = event.target.value;
                  onChange({ engine: nextEngine, model: "", effort: "", cliMode: "", agyOrchestrator: null });
                }}
              >
                <option value="">
                  {t("code.agentLaunch.defaultEngine", { engine: baseEngine?.label ?? baseEngineId ?? t("common.default") })}
                </option>
                {availableEngines.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {supportsModel && (
            <Field label={t("agy.orch.model")}>
              <Input
                list={models.length ? listId : undefined}
                value={value.model ?? ""}
                disabled={disabled}
                placeholder={t("code.agentLaunch.modelDefault")}
                onChange={(event) => onChange({ model: event.target.value })}
              />
              {models.length > 0 && (
                <datalist id={listId}>
                  {models.map((item) => (
                    <option key={item.id} value={item.id} />
                  ))}
                </datalist>
              )}
            </Field>
          )}
        </div>
      )}
      {(efforts.length > 0 || modes.length > 0) && (
        <div className={efforts.length > 0 && modes.length > 0 ? "form-grid" : "vstack"} style={{ gap: 10 }}>
          {efforts.length > 0 && (
            <Field label={t("agy.orch.effort")}>
              <Select
                value={value.effort ?? ""}
                disabled={disabled}
                onChange={(event) => onChange({ effort: event.target.value })}
              >
                <option value="">{t("agy.orch.effortDefault")}</option>
                {value.effort && !efforts.includes(value.effort) && <option value={value.effort}>{value.effort}</option>}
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
              <Select
                value={value.cliMode ?? ""}
                disabled={disabled}
                onChange={(event) => onChange({ cliMode: event.target.value })}
              >
                <option value="">{t("code.agentLaunch.modeDefault")}</option>
                {value.cliMode && !modes.includes(value.cliMode) && <option value={value.cliMode}>{value.cliMode}</option>}
                {modes.map((mode) => (
                  <option key={mode} value={mode}>
                    {mode}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
      )}
      {isAgy && effectiveEngine && (
        <AgyOrchestratorPicker
          variant="form"
          engine={effectiveEngine}
          value={value.agyOrchestrator ?? null}
          disabled={disabled}
          onChange={(next) => onChange({ agyOrchestrator: next })}
          testId={testId ? `${testId}-agy-orch` : undefined}
        />
      )}
      {!validation.ok && <div className="field-error">{validation.reason}</div>}
    </div>
  );

  if (variant === "compact") {
    return (
      <div className="launch-opts-compact">
        <button
          type="button"
          className={`btn btn-sm agy-orch-trigger${summary ? " is-active" : ""}`}
          aria-expanded={Boolean(anchor)}
          aria-label={summary || t("code.agentLaunch.options")}
          disabled={disabled}
          data-testid={testId ?? "launch-opts-trigger"}
          {...(summary ? tipProps(summary) : {})}
          onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
        >
          <SlidersHorizontal size={13} />
          <span className="truncate">{summary || t("code.agentLaunch.options")}</span>
        </button>
        {anchor && (
          <Popover anchor={anchor} onClose={() => setAnchor(null)}>
            <div className="agy-orch-popover" role="dialog" aria-label={t("code.agentLaunch.options")}>
              {fields}
            </div>
          </Popover>
        )}
      </div>
    );
  }

  if (collapsible) {
    return (
      <div className="vstack" style={{ gap: 8 }}>
        <Button
          size="sm"
          variant="ghost"
          icon={open ? ChevronDown : ChevronRight}
          onClick={() => setOpen((prev) => !prev)}
        >
          {summary ? `${t("code.agentLaunch.options")} · ${summary}` : t("code.agentLaunch.options")}
        </Button>
        {open && <div className="card vstack" style={{ gap: 10 }}>{fields}</div>}
      </div>
    );
  }

  return fields;
}
