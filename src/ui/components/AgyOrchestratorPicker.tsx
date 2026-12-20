import { GitFork, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AGY_ORCHESTRATOR_DEFAULTS,
  formatAgyOrchestratorSummary,
  normalizeAgyOrchestrator,
  parseAgyModelCatalog,
  type AgyOrchestratorConfig,
  type AgyOrchestratorRole,
} from "../../shared/launch-options.js";
import type { Engine } from "../../shared/api.js";
import { useT } from "../i18n/index.js";
import { usePlannerModels } from "../planner-models.js";
import { Button, Chip, Field, Input, Select, Toggle } from "./ui.js";

const OTHER = "\u0000other";

interface AgyOrchestratorPickerProps {
  value?: AgyOrchestratorConfig | null;
  engine?: Engine | null;
  onChange: (next: AgyOrchestratorConfig | null) => void;
  variant?: "form" | "compact";
  disabled?: boolean;
  testId?: string;
}

function RoleRow({
  label,
  role,
  families,
  onChange,
  disabled,
  idPrefix,
}: {
  label: string;
  role: AgyOrchestratorRole;
  families: ReturnType<typeof parseAgyModelCatalog>["families"];
  onChange: (next: AgyOrchestratorRole) => void;
  disabled?: boolean;
  idPrefix: string;
}) {
  const t = useT();
  const known = families.find((item) => item.id === role.model);
  const [customOpen, setCustomOpen] = useState(!known && Boolean(role.model));
  const [customDraft, setCustomDraft] = useState(role.model);
  useEffect(() => {
    if (!known && role.model) {
      setCustomOpen(true);
      setCustomDraft(role.model);
    }
  }, [known, role.model]);
  const efforts = known?.efforts ?? ["low", "medium", "high", "xhigh", "max"];
  const effortValue = role.effort && efforts.includes(role.effort) ? role.effort : (role.effort ?? "");

  return (
    <div className="agy-orch-role" data-testid={`${idPrefix}-role`}>
      <span className="agy-orch-role-label">{label}</span>
      <div className="agy-orch-role-controls">
        {customOpen ? (
          <div className="hstack" style={{ gap: 4, flex: 1, minWidth: 140 }}>
            <Input
              aria-label={`${label} ${t("agy.orch.model")}`}
              placeholder={t("agy.orch.customModel")}
              value={customDraft}
              disabled={disabled}
              onChange={(event) => {
                const next = event.target.value;
                setCustomDraft(next);
                const trimmed = next.trim();
                if (trimmed) onChange({ ...role, model: trimmed });
              }}
            />
            <Button
              size="sm"
              variant="ghost"
              icon={X}
              title={t("common.cancel")}
              disabled={disabled}
              onClick={() => {
                setCustomOpen(false);
                if (!known && families[0]) {
                  onChange({ model: families[0].id, effort: families[0].efforts.at(-1) });
                }
              }}
            />
          </div>
        ) : (
          <Select
            aria-label={`${label} ${t("agy.orch.model")}`}
            value={role.model}
            disabled={disabled}
            onChange={(event) => {
              const picked = event.target.value;
              if (picked === OTHER) {
                setCustomDraft(role.model);
                setCustomOpen(true);
                return;
              }
              const nextFamily = families.find((item) => item.id === picked);
              const keepEffort = role.effort && (!nextFamily || nextFamily.efforts.includes(role.effort)) ? role.effort : nextFamily?.efforts.at(-1);
              onChange({ model: picked, ...(keepEffort ? { effort: keepEffort } : {}) });
            }}
          >
            {families.map((family) => (
              <option key={family.id} value={family.id}>
                {family.label}
              </option>
            ))}
            <option value={OTHER}>{t("agy.orch.other")}</option>
          </Select>
        )}
        <Select
          aria-label={`${label} ${t("agy.orch.effort")}`}
          value={effortValue}
          disabled={disabled}
          onChange={(event) => {
            const nextEffort = event.target.value;
            onChange({ model: role.model, ...(nextEffort ? { effort: nextEffort } : {}) });
          }}
        >
          <option value="">{t("agy.orch.effortDefault")}</option>
          {role.effort && !efforts.includes(role.effort) && <option value={role.effort}>{role.effort}</option>}
          {efforts.map((level) => (
            <option key={level} value={level}>
              {t("orch.effortIs", { effort: level })}
            </option>
          ))}
        </Select>
      </div>
    </div>
  );
}

/**
 * Antigravity CLI 1.5.32+ Orchestrator mode picker: pairs a Planner (model + effort) with an
 * Executor (model + effort). Available in `form` (Agents) and `compact` popover (Chat, Code, Viby).
 */
export function AgyOrchestratorPicker({
  value,
  engine,
  onChange,
  variant = "form",
  disabled = false,
  testId,
}: AgyOrchestratorPickerProps) {
  const t = useT();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const active = useMemo(() => normalizeAgyOrchestrator(value), [value]);
  const enabled = Boolean(active?.enabled);
  const { models } = usePlannerModels(engine ?? undefined, variant === "form" || open);
  const catalog = useMemo(() => parseAgyModelCatalog(models.map((item) => item.id)), [models]);

  const planner: AgyOrchestratorRole = active?.planner ?? AGY_ORCHESTRATOR_DEFAULTS.planner;
  const executor: AgyOrchestratorRole = active?.executor ?? AGY_ORCHESTRATOR_DEFAULTS.executor;
  const summary = active ? formatAgyOrchestratorSummary(active) : "";

  useEffect(() => {
    if (variant !== "compact" || !open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [variant, open]);

  const toggle = (next: boolean) => {
    if (!next) onChange(null);
    else onChange({ enabled: true, planner, executor });
  };

  const body = (
    <div className="agy-orch-panel vstack" style={{ gap: 10 }}>
      <div className="vstack" style={{ gap: 4 }}>
        <Toggle
          checked={enabled}
          disabled={disabled}
          onChange={toggle}
          label={t("agy.orch.toggle")}
        />
        <span className="hint">{t("agy.orch.hint")}</span>
      </div>
      {enabled && (
        <>
          <RoleRow
            label={t("agy.orch.planner")}
            role={planner}
            families={catalog.families}
            disabled={disabled}
            idPrefix={`${testId ?? "agy-orch"}-planner`}
            onChange={(nextPlanner) => onChange({ enabled: true, planner: nextPlanner, executor })}
          />
          <RoleRow
            label={t("agy.orch.executor")}
            role={executor}
            families={catalog.families}
            disabled={disabled}
            idPrefix={`${testId ?? "agy-orch"}-executor`}
            onChange={(nextExecutor) => onChange({ enabled: true, planner, executor: nextExecutor })}
          />
          <div className="hstack wrap" style={{ gap: 6 }}>
            <Chip tone="accent" icon={GitFork}>
              {summary}
            </Chip>
          </div>
        </>
      )}
    </div>
  );

  if (variant === "form") {
    return (
      <div className="card agy-orch-card" data-testid={testId ?? "agy-orch-form"}>
        <Field label={t("agy.orch.title")}>{body}</Field>
      </div>
    );
  }

  return (
    <div className="agy-orch-compact" ref={rootRef}>
      <button
        type="button"
        className={`btn btn-sm agy-orch-trigger${enabled ? " is-active" : ""}`}
        aria-expanded={open}
        aria-controls={`${uid}-pop`}
        aria-label={enabled ? summary : t("agy.orch.short")}
        disabled={disabled}
        data-testid={testId ?? "agy-orch-trigger"}
        onClick={() => setOpen((prev) => !prev)}
      >
        <GitFork size={13} />
        <span className="truncate">{enabled ? summary : t("agy.orch.short")}</span>
      </button>
      {open && (
        <div
          id={`${uid}-pop`}
          className="agy-orch-popover card"
          role="dialog"
          aria-label={t("agy.orch.title")}
          data-testid={testId ? `${testId}-popover` : "agy-orch-popover"}
        >
          {body}
        </div>
      )}
    </div>
  );
}
