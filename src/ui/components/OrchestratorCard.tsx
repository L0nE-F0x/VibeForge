import { useEffect, useRef, useState } from "react";
import { usePlannerModels } from "../planner-models.js";
import { effortForModel, plannerEfforts } from "../../shared/launch-options.js";
import { LOCAL_ENGINE_ID, isLocalConfigured, shortLocalModel, vibyLocalModel, vibyPlanner, vibyPlannerPatch } from "../../shared/local.js";
import { plannerChoices, RISK_POLICY_GROUPS } from "../../shared/orchestrator.js";
import { call, useEngines, useOrchestrator, useSettings } from "../api.js";
import { type Key, useT } from "../i18n/index.js";
import { maskPath, usePrivacy } from "../privacy.js";
import { useAction } from "../state.js";
import { useStepUp } from "../step-up.js";
import type { OrchestratorSettings, Settings, SettingsPatch } from "../../shared/api.js";
import { isAntigravity } from "../../shared/antigravity.js";
import { AntigravityPlannerNotice, useAntigravityPlannerCheck } from "./AntigravityNote.js";
import { Field, Input, Notice, Segmented, Select, Toggle, type FieldControl } from "./ui.js";

const OTHER = "\u0000other";

/** Settings → Orchestrator: which of your CLIs plans, with which model and effort, and whether a plan waits for Go. */
export function OrchestratorCard() {
  const settings = useSettings().data;
  return settings ? <PlannerSettings settings={settings} /> : null;
}

function PlannerSettings({ settings }: { settings: Settings }) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const { confirmStepUp } = useStepUp();
  const engines = useEngines().data ?? [];
  const [save] = useAction(async (patch: SettingsPatch) => call("settings.save", patch), t("settings.saveFailed"));
  // Maestro's own view says where a new workspace goes when this is left empty.
  const view = useOrchestrator().data;
  const antigravityCheck = useAntigravityPlannerCheck();
  const [opened, setOpened] = useState("");
  const current = settings.orchestrator;
  const local = settings.local;
  const localReady = Boolean(local.enabled && isLocalConfigured(local));
  // One row per CLI: model and effort have their own fields (plannerChoices).
  const planners = plannerChoices(engines, current.engine).map((engine) => (engine.id === LOCAL_ENGINE_ID ? { ...engine, available: localReady } : engine));
  if (local.enabled && !planners.some((engine) => engine.id === LOCAL_ENGINE_ID)) {
    planners.push({ id: LOCAL_ENGINE_ID, label: t("local.title"), bin: LOCAL_ENGINE_ID, args: [], available: localReady, path: null, local: true });
  }
  // What Viby plans with right now: Local when Local mode sends it there, else the planner picked
  // here (until one is picked, the first on this machine).
  const engineId = vibyPlanner({ local, localReady, picked: current.engine, engines: planners }) || current.engine;
  const selectedEngine = planners.find((engine) => engine.id === engineId);
  useEffect(() => setOpened(""), [engineId]);
  const { models, loading } = usePlannerModels(selectedEngine, opened === engineId);
  const currentEffort = engineId === current.engine ? (current.effort ?? "") : "";
  const isLocal = engineId === LOCAL_ENGINE_ID;
  const currentModel = isLocal ? local.vibyModel : (engineId === current.engine ? current.model : "");
  const levels = selectedEngine ? plannerEfforts(selectedEngine, currentModel, models) : [];
  // Only the planner pick moves Viby between Local and Cloud (vibyPlannerPatch); a model or effort is the shown planner's.
  const saveOrchestrator = (orchestrator: OrchestratorSettings) => void save({ orchestrator });
  const pickPlanner = async (picked: string) => {
    if (!(await antigravityCheck(planners.find((engine) => engine.id === picked), engineId))) return;
    const patch = vibyPlannerPatch(picked, local, current);
    if (patch.orchestrator || patch.local) void save(patch);
  };
  const localMode = local.enabled && local.active;
  const modeHint =
    current.mode === "plan" ? t("orch.mode.planHint") : current.mode === "never" ? t("orch.mode.neverHint") : t("orch.mode.goHint");
  return (
    <div className="card vstack" style={{ gap: 14 }}>
      <div className="form-grid">
        <Field label={t("orch.planner")} hint={t("orch.plannerHint")}>
          <Select value={engineId} onChange={(event) => void pickPlanner(event.target.value)}>
            {!planners.some((engine) => engine.id === engineId) && <option value={engineId}>{engineId}</option>}
            {planners.map((engine) => (
              <option key={engine.id} value={engine.id} disabled={!engine.available && engine.id !== engineId}>
                {engine.id === LOCAL_ENGINE_ID ? t("local.title") : engine.label}
                {engine.available ? "" : ` ${engine.id === LOCAL_ENGINE_ID ? t("local.notReadyShort") : t("common.notOnPath")}`}
                {isAntigravity(engine) ? ` ${t("agy.notAdvised")}` : ""}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("orch.model")} hint={t("orch.modelHint")}>
          <ModelPick
            key={engineId}
            listed={models.map((item) => item.id)}
            loading={loading}
            load={() => setOpened(engineId)}
            value={currentModel}
            defaultLabel={isLocal ? t("local.vibySame") : t("orch.modelDefault")}
            onChange={(model) => {
              if (isLocal) {
                void save({ local: { vibyModel: model } });
              } else {
                saveOrchestrator({ ...current, engine: engineId, model, effort: selectedEngine ? effortForModel(selectedEngine, model, currentEffort, models) : "" });
              }
            }}
          />
        </Field>
        <Field label={t("orch.effort")} hint={t("orch.effortHint")}>
          <Select value={currentEffort} disabled={!levels.length && !currentEffort} onChange={(event) => saveOrchestrator({ ...current, engine: engineId, effort: event.target.value })}>
            <option value="">{t("orch.effortLowDefault")}</option>
            {currentEffort && !levels.includes(currentEffort) && <option value={currentEffort}>{currentEffort}</option>}
            {levels.map((level) => (
              <option key={level} value={level}>
                {t("orch.effortIs", { effort: level })}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("orch.modeLabel")} hint={modeHint}>
          <Segmented
            value={current.mode}
            options={[
              { value: "plan", label: t("orch.mode.plan") },
              { value: "go", label: t("orch.mode.go") },
              { value: "never", label: t("orch.mode.never") },
            ]}
            onChange={(mode) => {
              void (async () => {
                if (mode === "never" && current.mode !== "never") {
                  const ok = await confirmStepUp("viby-never-ask");
                  if (!ok) return;
                }
                await save({ orchestrator: { ...current, mode } });
              })();
            }}
          />
        </Field>
        <Field label={t("orch.terseLabel")} hint={t("orch.terseHint")}>
          <Toggle checked={current.terse !== false} onChange={(terse) => void save({ orchestrator: { ...current, terse } })} />
        </Field>
        <Field label={t("orch.fullControlLabel")} hint={t("orch.fullControlHint")}>
          <Toggle
            checked={Boolean(current.fullControl)}
            onChange={(fullControl) => {
              void (async () => {
                if (fullControl && !current.fullControl) {
                  const ok = await confirmStepUp("viby-full-control");
                  if (!ok) return;
                }
                await save({ orchestrator: { ...current, fullControl } });
              })();
            }}
          />
        </Field>
        <Field
          label={t("orch.projectsFolder")}
          hint={t("orch.projectsFolderHint", { folder: privacyOn ? maskPath(view?.projectsFolder ?? "~/Projects") : (view?.projectsFolder ?? "~/Projects") })}
        >
          <FolderInput
            value={privacyOn && current.projectsFolder ? maskPath(current.projectsFolder) : current.projectsFolder}
            placeholder={privacyOn ? maskPath(view?.projectsFolder ?? "~/Projects") : (view?.projectsFolder ?? "~/Projects")}
            readOnly={privacyOn}
            onChange={(projectsFolder) => !privacyOn && void save({ orchestrator: { ...current, projectsFolder } })}
          />
        </Field>
      </div>
      {current.fullControl && <Notice tone="warn">{t("orch.fullControlWarning")}</Notice>}
      {isAntigravity(selectedEngine) && <AntigravityPlannerNotice />}
      {localMode && (
        <Notice>
          {isLocal
            ? t("orch.localNoteLocal", { model: shortLocalModel(vibyLocalModel(local)) || t("local.title") })
            : t("orch.localNoteCloud")}
        </Notice>
      )}
      <details className="orch-risk-details">
        <summary>{t("orch.riskSummary")}</summary>
        <div className="orch-risk-grid">
          <div className="orch-risk-col">
            <div className="orch-risk-title">{t("orch.riskLowTitle")}</div>
            <ul className="orch-risk-list">
              {RISK_POLICY_GROUPS.filter((item) => item.risk === "low").map((item) => (
                <li key={item.key}>{t(item.key as Key)}</li>
              ))}
            </ul>
          </div>
          <div className="orch-risk-col">
            <div className="orch-risk-title">{t("orch.riskHighTitle")}</div>
            <ul className="orch-risk-list">
              {RISK_POLICY_GROUPS.filter((item) => item.risk === "high").map((item) => (
                <li key={item.key}>{t(item.key as Key)}</li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    </div>
  );
}

/** A folder typed in (~ allowed), saved once the field is left. */
function FolderInput({ value, placeholder, readOnly, onChange }: { value: string; placeholder: string; readOnly?: boolean; onChange: (folder: string) => void }) {
  const [typed, setTyped] = useState(value);
  useEffect(() => setTyped(value), [value]);
  return (
    <Input
      className={`mono${readOnly ? " privacy-masked" : ""}`}
      value={typed}
      placeholder={placeholder}
      readOnly={readOnly}
      onChange={(event) => setTyped(event.target.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") (event.target as HTMLInputElement).blur();
      }}
      onBlur={() => !readOnly && typed.trim() !== value && onChange(typed.trim())}
    />
  );
}

/**
 * The planner's model: its default, the ones it lists (asked for the first time the list is
 * opened, since Grok Build and Antigravity ask their own service), or a name typed in.
 */
function ModelPick({ listed, loading, load, value, defaultLabel, onChange, id }: { listed: string[]; loading: boolean; load: () => void; value: string; defaultLabel?: string; onChange: (model: string) => void; id?: string }) {
  const t = useT();
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState(value);
  const skipBlurRef = useRef(false);
  useEffect(() => setTyped(value), [value]);
  if (typing) {
    return (
      <Input
        id={id}
        className="mono"
        autoFocus
        value={typed}
        placeholder={t("orch.modelPlaceholder")}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={() => {
          setTyping(false);
          if (skipBlurRef.current) {
            skipBlurRef.current = false;
            return;
          }
          if (typed.trim() !== value) onChange(typed.trim());
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            skipBlurRef.current = true;
            setTyped(value);
            setTyping(false);
          }
        }}
      />
    );
  }
  return (
    <Select
      id={id}
      value={value}
      onFocus={load}
      onPointerDown={load}
      onChange={(event) => {
        if (event.target.value === OTHER) {
          skipBlurRef.current = false;
          setTyped(value);
          setTyping(true);
        } else onChange(event.target.value);
      }}
    >
      <option value="">{defaultLabel ?? t("orch.modelDefault")}</option>
      {value && !listed.includes(value) && <option value={value}>{value}</option>}
      {listed.map((model) => (
        <option key={model} value={model}>
          {model}
        </option>
      ))}
      {loading && <option disabled>{t("orch.modelsLoading")}</option>}
      <option value={OTHER}>{t("orch.modelOther")}</option>
    </Select>
  );
}
// A Field labels it like a plain Select.
(ModelPick as FieldControl).fieldName = "id";
