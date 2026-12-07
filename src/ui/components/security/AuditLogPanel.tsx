import { Copy, RefreshCw, ScrollText, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { AuditCategory, AuditEvent, AuditOutcome } from "../../../shared/api.js";
import { call, useDebounced } from "../../api.js";
import { useT, type Key } from "../../i18n/index.js";
import { maskSecrets, usePrivacy } from "../../privacy.js";
import { useAction, useConfirm, useToast } from "../../state.js";
import { useStepUp } from "../../step-up.js";
import { Button, Chip, Input, Select } from "../ui.js";

const CATEGORIES: readonly AuditCategory[] = [
  "auth",
  "lockdown",
  "phone",
  "computer-use",
  "viby",
  "sync",
  "control-socket",
  "engines",
  "policy",
];

const OUTCOMES: readonly AuditOutcome[] = ["ok", "denied", "failed", "info"];

const CATEGORY_KEY: Record<AuditCategory, Key> = {
  auth: "security.audit.category.auth",
  lockdown: "security.audit.category.lockdown",
  phone: "security.audit.category.phone",
  "computer-use": "security.audit.category.computer-use",
  viby: "security.audit.category.viby",
  sync: "security.audit.category.sync",
  "control-socket": "security.audit.category.control-socket",
  engines: "security.audit.category.engines",
  policy: "security.audit.category.policy",
};

const OUTCOME_KEY: Record<AuditOutcome, Key> = {
  ok: "security.audit.outcome.ok",
  denied: "security.audit.outcome.denied",
  failed: "security.audit.outcome.failed",
  info: "security.audit.outcome.info",
};

function outcomeTone(outcome: AuditOutcome): "ok" | "warn" | "bad" | "info" {
  if (outcome === "ok") return "ok";
  if (outcome === "denied") return "warn";
  if (outcome === "failed") return "bad";
  return "info";
}

function formatAuditTime(iso: string, language: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(language, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function AuditLogPanel({
  initialEvents,
  auditCount,
}: {
  initialEvents?: AuditEvent[];
  auditCount?: number;
}) {
  const t = useT();
  const { push } = useToast();
  const confirm = useConfirm();
  const { active: privacyOn } = usePrivacy();

  const [category, setCategory] = useState<AuditCategory | "all">("all");
  const [outcome, setOutcome] = useState<AuditOutcome | "all">("all");
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounced(search.trim(), 180);
  const [events, setEvents] = useState<AuditEvent[]>(initialEvents ?? []);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (initialEvents !== undefined) return;
    setLoading(true);
    try {
      const list = await call("security.auditList", {
        category,
        outcome,
        ...(debouncedSearch ? { search: debouncedSearch } : {}),
        limit: 200,
      });
      setEvents(list);
    } catch {
      /* keep previous list */
    } finally {
      setLoading(false);
    }
  }, [category, outcome, debouncedSearch, initialEvents]);

  useEffect(() => {
    void load();
  }, [load, auditCount]);

  const [exportLog, exporting] = useAction(async () => {
    const raw = await call("security.auditExport", {
      category,
      outcome,
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      limit: 1000,
    });
    const text = privacyOn ? maskSecrets(raw) : raw;
    await call("app.copyText", text);
    push("success", t("security.audit.exported"));
  });

  const { confirmStepUp } = useStepUp();
  const [clearLog, clearing] = useAction(async () => {
    const ok = await confirm({
      title: t("security.audit.clearTitle"),
      body: t("security.audit.clearBody"),
      confirm: t("security.audit.clear"),
      danger: true,
    });
    if (!ok) return;
    if (!(await confirmStepUp("loosen-security"))) return;
    await call("security.auditClear");
    setEvents([]);
    push("info", t("security.audit.cleared"));
  });

  return (
    <div className="card vstack security-subcard" style={{ gap: 12 }}>
      <div className="hstack wrap" style={{ gap: 8 }}>
        <ScrollText size={15} className="accent-text" />
        <h3 className="grow">{t("security.audit.title")}</h3>
        <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>
          {t.count("security.audit.count", events.length)}
        </span>
        <Button size="sm" variant="ghost" icon={RefreshCw} busy={loading} onClick={() => void load()}>
          {t("common.refresh")}
        </Button>
        <Button size="sm" icon={Copy} busy={exporting} disabled={events.length === 0} onClick={() => void exportLog()}>
          {t("security.audit.export")}
        </Button>
        <Button size="sm" variant="ghost" icon={Trash2} busy={clearing} disabled={events.length === 0} onClick={() => void clearLog()}>
          {t("security.audit.clear")}
        </Button>
      </div>
      <p className="faint" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
        {t("security.audit.lead")}
      </p>

      <div className="security-audit-filters">
        <Select
          value={category}
          aria-label={t("security.audit.categoryAll")}
          onChange={(event) => setCategory(event.target.value as AuditCategory | "all")}
        >
          <option value="all">{t("security.audit.categoryAll")}</option>
          {CATEGORIES.map((item) => (
            <option key={item} value={item}>
              {t(CATEGORY_KEY[item])}
            </option>
          ))}
        </Select>
        <Select
          value={outcome}
          aria-label={t("security.audit.outcomeAll")}
          onChange={(event) => setOutcome(event.target.value as AuditOutcome | "all")}
        >
          <option value="all">{t("security.audit.outcomeAll")}</option>
          {OUTCOMES.map((item) => (
            <option key={item} value={item}>
              {t(OUTCOME_KEY[item])}
            </option>
          ))}
        </Select>
        <Input
          className="grow"
          value={search}
          placeholder={t("security.audit.search")}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>

      {events.length === 0 ? (
        <div className="security-audit-empty faint">{t("security.audit.empty")}</div>
      ) : (
        <div className="security-audit-list" role="log" aria-label={t("security.audit.title")}>
          {events.map((event) => (
            <div key={event.id} className="security-audit-row">
              <span className="security-audit-time mono faint">{formatAuditTime(event.at, t.language)}</span>
              <Chip>{t(CATEGORY_KEY[event.category])}</Chip>
              <Chip tone={outcomeTone(event.outcome)}>{t(OUTCOME_KEY[event.outcome])}</Chip>
              <span className="security-audit-summary grow selectable">
                {privacyOn ? maskSecrets(event.summary) : event.summary}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
